#!/usr/bin/env python3
"""轻量只读监控聚合服务（仅监听 127.0.0.1:8119，挂载于 admin.example.com mTLS 反代下）。

设计要点：
- 增量游标（inode + offset）只读取 Nginx access.log 新增末尾字节，IO 几乎为 0；
- 采集宿主机 /proc 与 statvfs 指标（CPU / 内存 / 磁盘 / 负载 / 运行时间）；
- 探测本机 11 个 Go 服务 /healthz 健康状态；
- 强制校验 Bearer Session Token（调内网 Auth /api/v1/auth/me 并要求 admin 或 platform_admin 角色）。
"""

import base64
import collections
import datetime
import hashlib
import ipaddress
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN_HOST = os.getenv("MONITOR_HOST", "127.0.0.1")
LISTEN_PORT = int(os.getenv("MONITOR_PORT", "8119"))
AUTH_URL = os.getenv("AUTH_URL", "http://127.0.0.1:8112").rstrip("/")
PLATFORM_URL = os.getenv("PLATFORM_URL", "https://agent-platform-106957915673.asia-east2.run.app").rstrip("/")
INTERNAL_TOKEN_SECRET = os.getenv("INTERNAL_TOKEN_SECRET", "")
BAN_CONF_PATH = os.getenv("BAN_CONF_PATH", "/etc/nginx/conf.d/ihub_deny_ips.conf")
BAN_META_PATH = os.getenv("BAN_META_PATH", "/server/ihub-agents/monitor/bans.json")
CACHE_TTL_SEC = 10

LOG_FILES = {
    "chat": "/var/log/nginx/chat.example.com.access.log",
    "admin": "/var/log/nginx/admin.example.com.access.log",
}

SERVICES = [
    ("gateway", "业务网关", 8101),
    ("streamer", "流式下行", 8102),
    ("dialog-manager", "对话管理", 8103),
    ("gateway-internal", "网关内网(认证管理)", 8112),
]

# Nginx combined 日志解析
LOG_RE = re.compile(
    r'^(?P<ip>\S+)\s+\S+\s+\S+\s+\[(?P<time>[^\]]+)\]\s+"(?P<method>\S+)\s+(?P<path>\S+)\s+\S+"\s+(?P<status>\d{3})\s+(?P<bytes>\d+)'
)
SENSITIVE_SCAN_RE = re.compile(r"(\.env|\.git|wp-login|wp-admin|phpmyadmin|actuator|/etc/passwd|shell\.php)", re.I)

TZ_CST = datetime.timezone(datetime.timedelta(hours=8))


def parse_log_time(raw: str) -> datetime.datetime | None:
    try:
        dt = datetime.datetime.strptime(raw, "%d/%b/%Y:%H:%M:%S %z")
        return dt.astimezone(TZ_CST)
    except Exception:
        return None


def normalize_path(raw: str) -> str:
    path = raw.split("?", 1)[0]
    # 归一化 UUID / 长 ID，便于聚合统计
    path = re.sub(r"/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}", "/:id", path)
    path = re.sub(r"/[0-9a-fA-F]{24,}", "/:id", path)
    return path[:80]


class IncrementalLogStats:
    """按 inode + offset 增量读取 Nginx 日志并按天累加内存统计。"""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.cursors: dict[str, tuple[int, int]] = {}
        self.day = ""
        self.reset_day(self._today())

    @staticmethod
    def _today() -> str:
        return datetime.datetime.now(TZ_CST).strftime("%Y-%m-%d")

    def reset_day(self, day: str) -> None:
        self.day = day
        self.total_requests = 0
        self.api_requests = 0
        self.error_4xx = 0
        self.error_5xx = 0
        self.ok_2xx = 0
        self.other_status = 0
        self.bytes_sent = 0
        self.by_site: dict[str, int] = collections.Counter()
        self.hourly: dict[str, int] = {f"{h:02d}": 0 for h in range(24)}
        self.ips: dict[str, dict] = {}
        self.paths: dict[str, int] = collections.Counter()
        self.suspicious_ips: set[str] = set()

    def refresh(self) -> None:
        with self.lock:
            today = self._today()
            if today != self.day:
                # 跨天重置每日统计，同时从头读取当前文件以不漏当天记录
                self.reset_day(today)
                self.cursors.clear()

            for site, filepath in LOG_FILES.items():
                self._consume_file(site, filepath, today)

    def _consume_file(self, site: str, filepath: str, today: str) -> None:
        try:
            st = os.stat(filepath)
        except OSError:
            return
        inode = st.st_ino
        size = st.st_size
        prev_inode, prev_offset = self.cursors.get(site, (0, 0))
        if inode != prev_inode or size < prev_offset:
            prev_offset = 0
        if size == prev_offset:
            return

        # 首次启动且文件很大时，只读末尾 2MB，避免高 IO
        if prev_offset == 0 and size > 2 * 1024 * 1024:
            prev_offset = size - 2 * 1024 * 1024

        try:
            with open(filepath, "rb") as f:
                f.seek(prev_offset)
                chunk = f.read()
                new_offset = f.tell()
        except OSError:
            return

        # 如果末尾不是换行符，避免读到半行，等下次补全
        last_nl = chunk.rfind(b"\n")
        if last_nl == -1:
            return
        if last_nl < len(chunk) - 1:
            new_offset -= len(chunk) - 1 - last_nl
            chunk = chunk[: last_nl + 1]

        self.cursors[site] = (inode, new_offset)
        for raw_line in chunk.decode("utf-8", errors="ignore").splitlines():
            m = LOG_RE.match(raw_line)
            if not m:
                continue
            dt = parse_log_time(m.group("time"))
            if not dt or dt.strftime("%Y-%m-%d") != today:
                continue
            ip = m.group("ip")
            method = m.group("method")
            raw_path = m.group("path")
            status = int(m.group("status"))
            nbytes = int(m.group("bytes"))

            self.total_requests += 1
            self.bytes_sent += nbytes
            self.by_site[site] += 1
            hour_key = dt.strftime("%H")
            self.hourly[hour_key] = self.hourly.get(hour_key, 0) + 1

            if 200 <= status < 300:
                self.ok_2xx += 1
            elif 400 <= status < 500:
                self.error_4xx += 1
            elif 500 <= status < 600:
                self.error_5xx += 1
            else:
                self.other_status += 1

            norm_path = normalize_path(raw_path)
            if norm_path.startswith("/api/"):
                self.api_requests += 1
            self.paths[f"{method} {norm_path}"] += 1

            rec = self.ips.get(ip)
            ts_str = dt.strftime("%H:%M:%S")
            if rec is None:
                rec = {"ip": ip, "count": 0, "errors": 0, "last_seen": ts_str, "sites": set(), "suspicious": False}
                self.ips[ip] = rec
            rec["count"] += 1
            if status >= 400:
                rec["errors"] += 1
            rec["last_seen"] = ts_str
            rec["sites"].add(site)
            if SENSITIVE_SCAN_RE.search(raw_path):
                rec["suspicious"] = True
                self.suspicious_ips.add(ip)

    def snapshot(self) -> dict:
        self.refresh()
        with self.lock:
            top_ips = sorted(self.ips.values(), key=lambda x: x["count"], reverse=True)[:10]
            top_ips_out = [
                {
                    "ip": r["ip"],
                    "count": r["count"],
                    "errors": r["errors"],
                    "last_seen": r["last_seen"],
                    "sites": sorted(r["sites"]),
                    "suspicious": r["suspicious"],
                }
                for r in top_ips
            ]
            top_paths = [{"path": p, "count": c} for p, c in self.paths.most_common(10)]
            hourly_series = [{"hour": f"{h:02d}:00", "count": self.hourly[f"{h:02d}"]} for h in range(24)]
            return {
                "day": self.day,
                "total_requests": self.total_requests,
                "api_requests": self.api_requests,
                "unique_ips": len(self.ips),
                "suspicious_ips": len(self.suspicious_ips),
                "bytes_sent": self.bytes_sent,
                "status": {
                    "ok_2xx": self.ok_2xx,
                    "err_4xx": self.error_4xx,
                    "err_5xx": self.error_5xx,
                    "other": self.other_status,
                },
                "by_site": dict(self.by_site),
                "hourly": hourly_series,
                "top_ips": top_ips_out,
                "top_paths": top_paths,
            }


def _read_cpu_times() -> tuple[int, int]:
    with open("/proc/stat", "r", encoding="utf-8") as f:
        parts = f.readline().split()[1:]
    vals = [int(x) for x in parts[:8]]
    idle = vals[3] + vals[4]
    total = sum(vals)
    return idle, total


def read_system_metrics() -> dict:
    # CPU 采样 150ms 计算瞬时使用率
    cpu_percent = 0.0
    try:
        i1, t1 = _read_cpu_times()
        time.sleep(0.15)
        i2, t2 = _read_cpu_times()
        dt = t2 - t1
        if dt > 0:
            cpu_percent = round(max(0.0, min(100.0, (1.0 - (i2 - i1) / dt) * 100.0)), 1)
    except OSError:
        pass

    # 内存
    mem_total = mem_avail = 0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    mem_total = int(line.split()[1]) * 1024
                elif line.startswith("MemAvailable:"):
                    mem_avail = int(line.split()[1]) * 1024
    except OSError:
        pass
    mem_used = max(0, mem_total - mem_avail)
    mem_percent = round((mem_used / mem_total * 100.0), 1) if mem_total > 0 else 0.0

    # 磁盘
    du = shutil.disk_usage("/")
    disk_percent = round((du.used / du.total * 100.0), 1) if du.total > 0 else 0.0

    # 负载与运行时间
    load1 = load5 = load15 = 0.0
    try:
        with open("/proc/loadavg", "r", encoding="utf-8") as f:
            parts = f.read().split()
            load1, load5, load15 = float(parts[0]), float(parts[1]), float(parts[2])
    except OSError:
        pass

    uptime_sec = 0
    try:
        with open("/proc/uptime", "r", encoding="utf-8") as f:
            uptime_sec = int(float(f.read().split()[0]))
    except OSError:
        pass

    cpu_cores = os.cpu_count() or 1
    return {
        "cpu_percent": cpu_percent,
        "cpu_cores": cpu_cores,
        "mem_total_bytes": mem_total,
        "mem_used_bytes": mem_used,
        "mem_percent": mem_percent,
        "disk_total_bytes": du.total,
        "disk_used_bytes": du.used,
        "disk_percent": disk_percent,
        "load": {"1m": load1, "5m": load5, "15m": load15},
        "uptime_seconds": uptime_sec,
    }


def probe_services() -> list[dict]:
    out = []
    for name, label, port in SERVICES:
        url = f"http://127.0.0.1:{port}/healthz"
        t0 = time.monotonic()
        healthy = False
        code = 0
        try:
            with urllib.request.urlopen(url, timeout=1.5) as r:
                code = r.status
                healthy = 200 <= code < 300
        except urllib.error.HTTPError as e:
            code = e.code
        except Exception:
            code = 0
        ms = int((time.monotonic() - t0) * 1000)
        out.append({"name": name, "label": label, "port": port, "healthy": healthy, "status": code, "latency_ms": ms})
    return out


def verify_admin_token(auth_header: str) -> tuple[bool, str]:
    if not auth_header or not auth_header.startswith("Bearer "):
        return False, ""
    req = urllib.request.Request(
        f"{AUTH_URL}/api/v1/auth/me",
        headers={"Authorization": auth_header},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=3.0) as r:
            if r.status != 200:
                return False, ""
            data = json.loads(r.read().decode("utf-8"))
        if data.get("code") != 0:
            return False, ""
        user_data = data.get("data") or {}
        roles = user_data.get("roles") or []
        ok = any(role in ("admin", "platform_admin") for role in roles)
        actor = str(user_data.get("username") or user_data.get("user_id") or user_data.get("id") or "admin")
        return ok, actor
    except Exception:
        return False, ""


class IPBanManager:
    """基于 Nginx 黑名单文件（http 层 include）的安全封禁管理器。

    - 仅影响 Web 80/443，不触碰 SSH 22 端口；
    - 严禁封禁回环/私网/保留地址及当前管理员自身 IP；
    - 先写临时文件 -> nginx -t 校验通过 -> 原子替换并 reload，失败自动回滚。
    """

    def __init__(self, conf_path: str, meta_path: str) -> None:
        self.conf_path = conf_path
        self.meta_path = meta_path
        self.lock = threading.Lock()
        self.bans: dict[str, dict] = {}
        self._load()

    def _load(self) -> None:
        try:
            with open(self.meta_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                self.bans = data
        except FileNotFoundError:
            self.bans = {}
        except Exception:
            self.bans = {}

    def _validate_ip(self, raw_ip: str, caller_ip: str) -> str:
        ip_str = (raw_ip or "").strip()
        if not ip_str:
            raise ValueError("IP 地址不能为空")
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            raise ValueError("IP 地址格式非法")
        canonical = str(addr)
        if addr.is_loopback or addr.is_private or addr.is_link_local or addr.is_multicast or addr.is_unspecified or addr.is_reserved:
            raise ValueError("禁止封禁回环、内网或保留网段地址")
        if caller_ip:
            try:
                if canonical == str(ipaddress.ip_address(caller_ip.strip())):
                    raise ValueError("禁止封禁当前管理端自身 IP")
            except ValueError as e:
                if "禁止封禁" in str(e):
                    raise
        return canonical

    def _render_conf(self, bans: dict[str, dict]) -> str:
        lines = [
            "# 由 ihub-monitor 自动维护，请勿手工修改",
            f"# 更新时间: {datetime.datetime.now(TZ_CST).isoformat()}",
        ]
        for ip in sorted(bans.keys()):
            lines.append(f"deny {ip};")
        return "\n".join(lines) + "\n"

    def _apply_files(self, new_bans: dict[str, dict]) -> None:
        conf_dir = os.path.dirname(self.conf_path) or "."
        meta_dir = os.path.dirname(self.meta_path) or "."
        os.makedirs(conf_dir, exist_ok=True)
        os.makedirs(meta_dir, exist_ok=True)

        old_conf = None
        if os.path.exists(self.conf_path):
            with open(self.conf_path, "r", encoding="utf-8") as f:
                old_conf = f.read()

        fd, tmp_conf = tempfile.mkstemp(prefix=".ihub_deny_", dir=conf_dir)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(self._render_conf(new_bans))
            os.chmod(tmp_conf, 0o644)
            os.replace(tmp_conf, self.conf_path)
            check = subprocess.run(["nginx", "-t"], capture_output=True, text=True, timeout=10)
            if check.returncode != 0:
                if old_conf is not None:
                    with open(self.conf_path, "w", encoding="utf-8") as f:
                        f.write(old_conf)
                raise RuntimeError(f"nginx -t 校验失败: {(check.stderr or check.stdout).strip()[:200]}")
            reload_res = subprocess.run(["systemctl", "reload", "nginx"], capture_output=True, text=True, timeout=10)
            if reload_res.returncode != 0:
                if old_conf is not None:
                    with open(self.conf_path, "w", encoding="utf-8") as f:
                        f.write(old_conf)
                raise RuntimeError(f"nginx reload 失败: {(reload_res.stderr or reload_res.stdout).strip()[:200]}")
        finally:
            if os.path.exists(tmp_conf):
                try:
                    os.unlink(tmp_conf)
                except OSError:
                    pass

        fd_m, tmp_meta = tempfile.mkstemp(prefix=".bans_", dir=meta_dir)
        try:
            with os.fdopen(fd_m, "w", encoding="utf-8") as f:
                json.dump(new_bans, f, ensure_ascii=False, indent=2)
            os.chmod(tmp_meta, 0o600)
            os.replace(tmp_meta, self.meta_path)
        finally:
            if os.path.exists(tmp_meta):
                try:
                    os.unlink(tmp_meta)
                except OSError:
                    pass

    def list(self) -> list[dict]:
        with self.lock:
            items = list(self.bans.values())
        items.sort(key=lambda x: x.get("banned_at", ""), reverse=True)
        return items

    def ip_set(self) -> set[str]:
        with self.lock:
            return set(self.bans.keys())

    def ban(self, raw_ip: str, reason: str, actor: str, caller_ip: str) -> dict:
        ip = self._validate_ip(raw_ip, caller_ip)
        clean_reason = (reason or "监控大屏手动封禁").strip()[:200]
        rec = {
            "ip": ip,
            "reason": clean_reason,
            "banned_by": actor,
            "banned_at": datetime.datetime.now(TZ_CST).strftime("%Y-%m-%d %H:%M:%S"),
        }
        with self.lock:
            new_bans = dict(self.bans)
            new_bans[ip] = rec
            self._apply_files(new_bans)
            self.bans = new_bans
        print(json.dumps({"event": "ip_banned", "ip": ip, "actor": actor, "reason": clean_reason}, ensure_ascii=False), flush=True)
        return rec

    def unban(self, raw_ip: str, actor: str) -> bool:
        try:
            ip = str(ipaddress.ip_address((raw_ip or "").strip()))
        except ValueError:
            raise ValueError("IP 地址格式非法")
        with self.lock:
            if ip not in self.bans:
                return False
            new_bans = dict(self.bans)
            new_bans.pop(ip, None)
            self._apply_files(new_bans)
            self.bans = new_bans
        print(json.dumps({"event": "ip_unbanned", "ip": ip, "actor": actor}, ensure_ascii=False), flush=True)
        return True


LOG_STATS = IncrementalLogStats()
BAN_MGR = IPBanManager(BAN_CONF_PATH, BAN_META_PATH)


def sign_internal_token() -> str:
    """与 shared/go/httpx 及 agent-platform/internal/permission/internal_auth.py 互通的 AES-256-GCM 签名。"""
    if not INTERNAL_TOKEN_SECRET:
        raise RuntimeError("未配置 INTERNAL_TOKEN_SECRET")
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    ts = str(int(time.time()))
    ts_sum = hashlib.md5(ts.encode("utf-8")).hexdigest()
    nonce_hex = secrets.token_bytes(16).hex()
    payload = f"{ts}|{ts_sum}|{nonce_hex}".encode("utf-8")
    key = hashlib.sha256(INTERNAL_TOKEN_SECRET.encode("utf-8")).digest()
    gcm_nonce = secrets.token_bytes(12)
    ct = AESGCM(key).encrypt(gcm_nonce, payload, None)
    return base64.b64encode(gcm_nonce + ct).decode("ascii")


def proxy_platform(method: str, path: str, body: bytes | None = None, timeout: float = 15.0) -> tuple[int, dict]:
    if not PLATFORM_URL:
        return 503, {"code": 10000, "message": "未配置 PLATFORM_URL", "data": None}
    headers = {"Content-Type": "application/json"}
    if path.startswith("/internal/"):
        headers["X-Internal-Token"] = sign_internal_token()
    req = urllib.request.Request(f"{PLATFORM_URL}{path}", data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8", errors="replace")
            return r.status, json.loads(raw) if raw else {"code": 0, "message": "ok", "data": None}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"code": 10003, "message": f"upstream status {e.code}", "data": None}
    except Exception as e:
        return 502, {"code": 10003, "message": f"agent-platform 请求失败: {e}", "data": None}


_CACHE_LOCK = threading.Lock()
_CACHE_DATA: dict | None = None
_CACHE_AT: float = 0.0


def invalidate_overview_cache() -> None:
    global _CACHE_DATA, _CACHE_AT
    with _CACHE_LOCK:
        _CACHE_DATA = None
        _CACHE_AT = 0.0


def get_overview() -> dict:
    global _CACHE_DATA, _CACHE_AT
    now = time.monotonic()
    with _CACHE_LOCK:
        if _CACHE_DATA is not None and (now - _CACHE_AT) < CACHE_TTL_SEC:
            return _CACHE_DATA

    traffic = LOG_STATS.snapshot()
    banned_set = BAN_MGR.ip_set()
    for row in traffic.get("top_ips", []):
        row["banned"] = row["ip"] in banned_set
    system = read_system_metrics()
    services = probe_services()
    online = sum(1 for s in services if s["healthy"])
    payload = {
        "generated_at": datetime.datetime.now(TZ_CST).isoformat(),
        "cache_ttl_sec": CACHE_TTL_SEC,
        "system": system,
        "traffic": traffic,
        "bans_count": len(banned_set),
        "services": {
            "online": online,
            "total": len(services),
            "items": services,
        },
    }
    with _CACHE_LOCK:
        _CACHE_DATA = payload
        _CACHE_AT = time.monotonic()
    return payload


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def _send(self, status: int, body: dict) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _caller_ip(self) -> str:
        real_ip = (self.headers.get("X-Real-IP") or "").strip()
        if real_ip:
            return real_ip
        xff = (self.headers.get("X-Forwarded-For") or "").strip()
        if xff:
            return xff.split(",")[0].strip()
        return ""

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self._send(200, {"code": 0, "message": "ok"})
            return
        if path == "/api/v1/monitor/overview":
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            self._send(200, {"code": 0, "message": "ok", "data": get_overview()})
            return
        if path == "/api/v1/monitor/bans":
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            items = BAN_MGR.list()
            self._send(200, {"code": 0, "message": "ok", "data": {"list": items, "total": len(items)}})
            return
        if path == "/api/v1/platform/health":
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            t0 = time.monotonic()
            # Cloud Run 前端网关保留 /healthz 会返回 Google 404，改用带签名的 /internal/platform/tools 探测连通性与鉴权互通。
            st, data = proxy_platform("GET", "/internal/platform/tools", timeout=10.0)
            ms = int((time.monotonic() - t0) * 1000)
            self._send(200, {
                "code": 0,
                "message": "ok",
                "data": {
                    "url": PLATFORM_URL,
                    "healthy": 200 <= st < 300,
                    "status": st,
                    "latency_ms": ms,
                    "detail": (data.get("data") if isinstance(data, dict) else None),
                },
            })
            return
        if path == "/api/v1/platform/tools":
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            st, data = proxy_platform("GET", "/internal/platform/tools", timeout=12.0)
            self._send(st, data)
            return
        if path == "/api/v1/platform/models":
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            st, data = proxy_platform("GET", "/internal/platform/models", timeout=12.0)
            self._send(st, data)
            return
        self._send(404, {"code": 10002, "message": "not found", "data": None})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path in ("/api/v1/platform/tools/register", "/api/v1/platform/model/chat"):
            ok, _ = verify_admin_token(self.headers.get("Authorization", ""))
            if not ok:
                self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(min(length, 262144)) if length > 0 else b"{}"
            target = "/internal/platform/tools/register" if path.endswith("/register") else "/internal/platform/model/chat"
            st, data = proxy_platform("POST", target, body=raw, timeout=20.0)
            self._send(st, data)
            return
        if path != "/api/v1/monitor/bans":
            self._send(404, {"code": 10002, "message": "not found", "data": None})
            return
        ok, actor = verify_admin_token(self.headers.get("Authorization", ""))
        if not ok:
            self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
            return
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(min(length, 65536)) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send(400, {"code": 10001, "message": "请求体 JSON 无效", "data": None})
            return
        try:
            rec = BAN_MGR.ban(body.get("ip", ""), body.get("reason", ""), actor, self._caller_ip())
            invalidate_overview_cache()
            self._send(200, {"code": 0, "message": "ok", "data": rec})
        except ValueError as e:
            self._send(400, {"code": 10001, "message": str(e), "data": None})
        except Exception as e:
            self._send(500, {"code": 10000, "message": str(e), "data": None})

    def do_DELETE(self) -> None:
        path = self.path.split("?", 1)[0]
        prefix = "/api/v1/monitor/bans/"
        if not path.startswith(prefix):
            self._send(404, {"code": 10002, "message": "not found", "data": None})
            return
        ok, actor = verify_admin_token(self.headers.get("Authorization", ""))
        if not ok:
            self._send(401, {"code": 11001, "message": "需要管理员登录态", "data": None})
            return
        ip_raw = urllib.parse.unquote(path[len(prefix):])
        try:
            removed = BAN_MGR.unban(ip_raw, actor)
            if not removed:
                self._send(404, {"code": 10002, "message": "该 IP 不在封禁列表中", "data": None})
                return
            invalidate_overview_cache()
            self._send(200, {"code": 0, "message": "ok", "data": {"ip": ip_raw, "unbanned": True}})
        except ValueError as e:
            self._send(400, {"code": 10001, "message": str(e), "data": None})
        except Exception as e:
            self._send(500, {"code": 10000, "message": str(e), "data": None})


def main() -> None:
    # 启动时预热一次增量游标
    LOG_STATS.snapshot()
    server = ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), Handler)
    print(f"ihub-monitor listening on {LISTEN_HOST}:{LISTEN_PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
