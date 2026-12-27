//! MCP 客户端传输层：支持 stdio 子进程与 Streamable HTTP。
//!
//! 协议版本按 `2025-06-18`、`2025-03-26`、`2024-11-05` 协商；
//! 服务端发来的 `ping` 回空结果，其它服务端请求一律返回 `-32601`。

use crate::local_tools::commands;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    env,
    io::{BufRead, BufReader, Read, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use url::Url;

pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
pub const MAX_TOOLS_PER_SERVER: usize = 128;
const MAX_STDERR_BYTES: usize = 4096;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct RawMcpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Option<Value>,
    pub read_only_hint: bool,
}

#[derive(Debug)]
pub struct CallError {
    pub message: String,
    /// 请求已发出但超时或传输中断，服务端执行结果无法确认。
    pub unknown: bool,
}

impl CallError {
    pub fn known(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unknown: false,
        }
    }

    pub fn unknown(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unknown: true,
        }
    }
}

/// 校验 Streamable HTTP 地址：必须为 `https`，仅回环地址允许 `http`。
pub fn validate_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("MCP 服务 URL 不能为空".into());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("MCP 服务 URL 格式无效：{e}"))?;
    match parsed.scheme() {
        "https" => {
            if parsed.host_str().is_none() {
                return Err("MCP 服务 URL 缺少主机名".into());
            }
            Ok(parsed)
        }
        "http" => {
            let Some(host) = parsed.host_str() else {
                return Err("MCP 服务 URL 缺少主机名".into());
            };
            if is_loopback_host(host) {
                Ok(parsed)
            } else {
                Err("远程 MCP HTTP 服务必须使用 https，仅回环地址（localhost / 127.0.0.1 / ::1）允许 http".into())
            }
        }
        scheme => Err(format!("不支持的 URL 协议：{scheme}（仅支持 https 或本机 http）")),
    }
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    lower
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

#[derive(Clone, Debug)]
pub enum TransportConfig {
    Stdio {
        command: String,
        args: Vec<String>,
        cwd: Option<String>,
        env: BTreeMap<String, String>,
        timeout: Duration,
    },
    Http {
        url: String,
        headers: BTreeMap<String, String>,
        timeout: Duration,
    },
}

pub struct McpClient {
    transport: Transport,
    next_id: AtomicU64,
    protocol_version: String,
}

enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
}

impl McpClient {
    pub fn connect(config: &TransportConfig) -> Result<Self, String> {
        let transport = match config {
            TransportConfig::Stdio {
                command,
                args,
                cwd,
                env,
                timeout,
            } => Transport::Stdio(StdioTransport::spawn(
                command,
                args,
                cwd.as_deref(),
                env,
                *timeout,
            )?),
            TransportConfig::Http {
                url,
                headers,
                timeout,
            } => {
                validate_http_url(url)?;
                Transport::Http(HttpTransport::new(url.clone(), headers.clone(), *timeout))
            }
        };

        let mut client = Self {
            transport,
            next_id: AtomicU64::new(1),
            protocol_version: SUPPORTED_PROTOCOL_VERSIONS[0].to_string(),
        };
        client.initialize()?;
        Ok(client)
    }

    fn initialize(&mut self) -> Result<(), String> {
        let params = json!({
            "protocolVersion": SUPPORTED_PROTOCOL_VERSIONS[0],
            "capabilities": {},
            "clientInfo": {
                "name": "ihub-chat-desktop",
                "version": env!("CARGO_PKG_VERSION"),
            }
        });
        let result = self
            .request_raw("initialize", params, false)
            .map_err(|e| format!("MCP 初始化失败：{}", e.message()))?;
        let negotiated = result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !SUPPORTED_PROTOCOL_VERSIONS.contains(&negotiated) {
            return Err(format!(
                "MCP 服务端协议版本不受支持：{negotiated:?}（支持：{}）",
                SUPPORTED_PROTOCOL_VERSIONS.join(", ")
            ));
        }
        self.protocol_version = negotiated.to_string();
        if let Transport::Http(ref mut http) = self.transport {
            http.protocol_version = Some(negotiated.to_string());
        }
        // notifications/initialized 为通知消息，部分服务端不返回内容，失败时仍报错以防半初始化。
        self.notify("notifications/initialized", json!({}))
            .map_err(|e| format!("发送 initialized 通知失败：{e}"))?;
        Ok(())
    }

    pub fn list_tools(&mut self) -> Result<Vec<RawMcpTool>, String> {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        let mut seen_cursors = std::collections::HashSet::new();

        loop {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let result = self
                .request("tools/list", params)
                .map_err(|e| format!("获取 MCP 工具列表失败：{}", e.message))?;
            let items = result
                .get("tools")
                .and_then(Value::as_array)
                .ok_or_else(|| "MCP tools/list 响应缺少 tools 数组".to_string())?;
            for item in items {
                if tools.len() >= MAX_TOOLS_PER_SERVER {
                    break;
                }
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let name = obj
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if name.is_empty() {
                    continue;
                }
                let description = obj
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let input_schema = obj
                    .get("inputSchema")
                    .or_else(|| obj.get("input_schema"))
                    .cloned();
                let read_only_hint = obj
                    .get("annotations")
                    .and_then(|a| a.get("readOnlyHint"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                tools.push(RawMcpTool {
                    name,
                    description,
                    input_schema,
                    read_only_hint,
                });
            }
            if tools.len() >= MAX_TOOLS_PER_SERVER {
                break;
            }
            let next = result
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            match next {
                Some(c) if seen_cursors.insert(c.clone()) => cursor = Some(c),
                _ => break,
            }
        }
        Ok(tools)
    }

    pub fn call_tool(
        &mut self,
        server_id: &str,
        raw_name: &str,
        arguments: &Value,
        default_args: &serde_json::Map<String, Value>,
        default_meta: &serde_json::Map<String, Value>,
        operation_id: Option<&str>,
    ) -> Result<Value, CallError> {
        let mut merged_args = match arguments.as_object() {
            Some(obj) => obj.clone(),
            None => serde_json::Map::new(),
        };
        // 固定入参覆盖同名模型参数，避免被提示注入改写。
        for (k, v) in default_args {
            merged_args.insert(k.clone(), v.clone());
        }
        let mut params = json!({
            "name": raw_name,
            "arguments": Value::Object(merged_args),
        });
        let mut meta = default_meta.clone();
        if let Some(op_id) = operation_id.filter(|s| !s.trim().is_empty()) {
            // ihub/operation_id 始终由原生层写入，不允许被用户固定元数据覆盖。
            meta.insert("ihub/operation_id".to_string(), Value::String(op_id.to_string()));
        }
        if !meta.is_empty() {
            params["_meta"] = Value::Object(meta);
        }
        let result = self.request("tools/call", params)?;
        format_tool_result(server_id, raw_name, &result).map_err(CallError::known)
    }

    pub fn is_alive(&mut self) -> bool {
        match &mut self.transport {
            Transport::Stdio(stdio) => stdio.is_alive(),
            Transport::Http(_) => true,
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, CallError> {
        match self.request_raw(method, params.clone(), true) {
            Ok(val) => Ok(val),
            Err(HttpOrRpcError::SessionExpired) => {
                // HTTP 会话过期（404）：清理旧 session 并重新初始化一次后重试。
                if let Transport::Http(ref mut http) = self.transport {
                    http.session_id = None;
                }
                self.initialize()
                    .map_err(|e| CallError::known(format!("MCP 会话过期后重新初始化失败：{e}")))?;
                self.request_raw(method, params, false)
                    .map_err(|e| e.into_call_error())
            }
            Err(other) => Err(other.into_call_error()),
        }
    }

    fn request_raw(
        &mut self,
        method: &str,
        params: Value,
        allow_session_retry: bool,
    ) -> Result<Value, HttpOrRpcError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        match &mut self.transport {
            Transport::Stdio(stdio) => stdio
                .request(id, &payload)
                .map_err(HttpOrRpcError::Call),
            Transport::Http(http) => http.request(id, &payload, allow_session_retry),
        }
    }

    fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        match &mut self.transport {
            Transport::Stdio(stdio) => stdio.notify(&payload),
            Transport::Http(http) => http.notify(&payload),
        }
    }
}

enum HttpOrRpcError {
    SessionExpired,
    Call(CallError),
}

impl HttpOrRpcError {
    fn into_call_error(self) -> CallError {
        match self {
            Self::SessionExpired => CallError::known("MCP HTTP 会话已过期"),
            Self::Call(e) => e,
        }
    }
}

impl HttpOrRpcError {
    fn message(&self) -> &str {
        match self {
            Self::SessionExpired => "MCP HTTP 会话已过期",
            Self::Call(e) => &e.message,
        }
    }
}

fn format_tool_result(server_id: &str, raw_name: &str, result: &Value) -> Result<Value, String> {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = extract_content_text(result.get("content"));
    if is_error {
        let msg = if text.is_empty() {
            format!("MCP 工具 {raw_name} 返回错误")
        } else {
            text
        };
        return Err(msg);
    }
    let mut out = json!({
        "content": text,
        "server": server_id,
        "tool": raw_name,
    });
    if let Some(structured) = result.get("structuredContent") {
        if !structured.is_null() {
            out["structured"] = structured.clone();
        }
    }
    Ok(out)
}

fn extract_content_text(content: Option<&Value>) -> String {
    let Some(items) = content.and_then(Value::as_array) else {
        return String::new();
    };
    let mut parts = Vec::new();
    for block in items {
        let Some(obj) = block.as_object() else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    parts.push(t.to_string());
                }
            }
            "image" | "audio" => {
                let mime = obj
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream");
                parts.push(format!("[{kind}:{mime}]"));
            }
            "resource" => {
                let mime = obj
                    .get("resource")
                    .and_then(|r| r.get("mimeType"))
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream");
                parts.push(format!("[resource:{mime}]"));
            }
            "resource_link" => {
                let mime = obj
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .unwrap_or("application/octet-stream");
                parts.push(format!("[resource_link:{mime}]"));
            }
            other if !other.is_empty() => {
                parts.push(format!("[{other}]"));
            }
            _ => {}
        }
    }
    parts.join("\n")
}

// ---------- Stdio Transport ----------

struct StdioTransport {
    child: Child,
    #[cfg(windows)]
    job: Option<commands::WinJob>,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    stderr_tail: Arc<Mutex<VecDeque<u8>>>,
    timeout: Duration,
}

impl StdioTransport {
    fn spawn(
        command: &str,
        args: &[String],
        cwd: Option<&str>,
        env_overrides: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let trimmed = command.trim();
        if trimmed.is_empty() {
            return Err("stdio 命令不能为空".into());
        }
        let resolved = resolve_command(trimmed)?;
        let mut builder = Command::new(&resolved);
        builder
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            let path = Path::new(dir);
            if !path.is_dir() {
                return Err(format!("MCP 工作目录不存在或不是目录：{dir}"));
            }
            builder.current_dir(path);
        }
        for (k, v) in env_overrides {
            if !k.trim().is_empty() {
                builder.env(k, v);
            }
        }

        #[cfg(windows)]
        let (mut child, job) = {
            use std::os::windows::process::CommandExt;
            const CREATE_FLAGS: u32 = 0x0800_0000 | 0x0000_0004; // CREATE_NO_WINDOW | CREATE_SUSPENDED
            builder.creation_flags(CREATE_FLAGS);
            let job = commands::WinJob::create()?;
            let mut child = builder
                .spawn()
                .map_err(|e| format!("启动 MCP 进程失败（{trimmed}）：{e}"))?;
            if let Err(e) = job.assign(&child) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            if let Err(e) = commands::resume_process(child.id()) {
                let _ = job.terminate();
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            (child, Some(job))
        };

        #[cfg(not(windows))]
        let mut child = builder
            .spawn()
            .map_err(|e| format!("启动 MCP 进程失败（{trimmed}）：{e}"))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法打开 MCP 子进程 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法打开 MCP 子进程 stdout".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法打开 MCP 子进程 stderr".to_string())?;

        let stdin = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_BYTES)));

        // stderr 采集线程：保留最后 4 KiB 用于诊断报错。
        let tail_clone = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let mut reader = stderr;
            let mut buf = [0u8; 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = tail_clone.lock() {
                            for &b in &buf[..n] {
                                if guard.len() >= MAX_STDERR_BYTES {
                                    guard.pop_front();
                                }
                                guard.push_back(b);
                            }
                        }
                    }
                }
            }
        });

        // stdout 读线程：逐行解析 JSON-RPC 2.0，路由响应并应答服务端请求。
        let pending_clone = Arc::clone(&pending);
        let stdin_clone = Arc::clone(&stdin);
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };
                        let Some(obj) = msg.as_object() else {
                            continue;
                        };
                        if let (Some(req_id), Some(method)) =
                            (obj.get("id"), obj.get("method").and_then(Value::as_str))
                        {
                            let reply = if method == "ping" {
                                json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })
                            } else {
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "error": { "code": -32601, "message": "method not supported" }
                                })
                            };
                            if let Ok(mut w) = stdin_clone.lock() {
                                if let Ok(bytes) = serde_json::to_vec(&reply) {
                                    let _ = w.write_all(&bytes);
                                    let _ = w.write_all(b"\n");
                                    let _ = w.flush();
                                }
                            }
                            continue;
                        }
                        if let Some(id) = obj.get("id").and_then(Value::as_u64) {
                            let sender = pending_clone
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(&id));
                            if let Some(tx) = sender {
                                let _ = tx.send(msg);
                            }
                        }
                    }
                }
            }
            // stdout EOF：清空等待队列以立即唤醒所有挂起请求。
            if let Ok(mut map) = pending_clone.lock() {
                map.clear();
            }
        });

        Ok(Self {
            child,
            #[cfg(windows)]
            job,
            stdin,
            pending,
            stderr_tail,
            timeout,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn stderr_snippet(&self) -> String {
        let Ok(guard) = self.stderr_tail.lock() else {
            return String::new();
        };
        if guard.is_empty() {
            return String::new();
        }
        let bytes: Vec<u8> = guard.iter().copied().collect();
        String::from_utf8_lossy(&bytes).trim().to_string()
    }

    fn write_json(&self, payload: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(payload).map_err(|e| format!("序列化请求失败：{e}"))?;
        bytes.push(b'\n');
        let mut w = self
            .stdin
            .lock()
            .map_err(|_| "MCP stdin 锁已损坏".to_string())?;
        w.write_all(&bytes)
            .and_then(|_| w.flush())
            .map_err(|e| format!("写入 MCP 子进程失败：{e}"))
    }

    fn notify(&self, payload: &Value) -> Result<(), String> {
        self.write_json(payload)
    }

    fn request(&self, id: u64, payload: &Value) -> Result<Value, CallError> {
        let (tx, rx) = mpsc::channel();
        {
            let mut map = self
                .pending
                .lock()
                .map_err(|_| CallError::known("MCP 等待队列锁已损坏"))?;
            map.insert(id, tx);
        }
        if let Err(e) = self.write_json(payload) {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&id);
            }
            return Err(CallError::known(e));
        }

        // 请求已写出，之后超时或断开都属于结果未知。
        let msg = match rx.recv_timeout(self.timeout) {
            Ok(msg) => msg,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                return Err(CallError::unknown(format!(
                    "MCP 请求超时（{} 秒）",
                    self.timeout.as_secs()
                )));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let tail = self.stderr_snippet();
                let detail = if tail.is_empty() {
                    "MCP 子进程意外退出".to_string()
                } else {
                    format!("MCP 子进程意外退出：{tail}")
                };
                return Err(CallError::unknown(detail));
            }
        };
        parse_rpc_result(&msg).map_err(CallError::known)
    }
}

impl Drop for StdioTransport {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            let _ = job.terminate();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Windows 下按 PATH + PATHEXT 解析命令，使 `npx` / `uvx` 等 `.cmd` 入口可直接启动。
fn resolve_command(command: &str) -> Result<PathBuf, String> {
    let path = Path::new(command);
    if path.components().count() > 1 || path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    #[cfg(windows)]
    {
        let pathext = env::var_os("PATHEXT")
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
        let exts: Vec<String> = pathext
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let has_ext = path.extension().is_some();
        if let Some(paths) = env::var_os("PATH") {
            for dir in env::split_paths(&paths) {
                if has_ext {
                    let candidate = dir.join(command);
                    if candidate.is_file() {
                        return Ok(candidate);
                    }
                } else {
                    for ext in &exts {
                        let candidate = dir.join(format!("{command}{ext}"));
                        if candidate.is_file() {
                            return Ok(candidate);
                        }
                    }
                }
            }
        }
        Ok(PathBuf::from(command))
    }
    #[cfg(not(windows))]
    {
        Ok(PathBuf::from(command))
    }
}

// ---------- Streamable HTTP Transport ----------

struct HttpTransport {
    url: String,
    headers: BTreeMap<String, String>,
    timeout: Duration,
    session_id: Option<String>,
    protocol_version: Option<String>,
    agent: ureq::Agent,
}

impl HttpTransport {
    fn new(url: String, headers: BTreeMap<String, String>, timeout: Duration) -> Self {
        let config = ureq::Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build();
        Self {
            url,
            headers,
            timeout,
            session_id: None,
            protocol_version: None,
            agent: ureq::Agent::new_with_config(config),
        }
    }

    fn post_json(&self, payload: &Value) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let body = serde_json::to_vec(payload).unwrap_or_default();
        let mut req = self
            .agent
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(sid) = &self.session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        if let Some(ver) = &self.protocol_version {
            req = req.header("MCP-Protocol-Version", ver);
        }
        for (k, v) in &self.headers {
            let key = k.trim();
            if key.is_empty()
                || key.eq_ignore_ascii_case("content-type")
                || key.eq_ignore_ascii_case("accept")
                || key.eq_ignore_ascii_case("mcp-session-id")
                || key.eq_ignore_ascii_case("mcp-protocol-version")
            {
                continue;
            }
            req = req.header(key, v);
        }
        req.send(body)
    }

    fn notify(&mut self, payload: &Value) -> Result<(), String> {
        let resp = self
            .post_json(payload)
            .map_err(|e| format!("HTTP 通知发送失败：{e}"))?;
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(());
        }
        Err(format!("MCP HTTP 服务返回状态码 {status}"))
    }

    fn request(
        &mut self,
        id: u64,
        payload: &Value,
        allow_session_retry: bool,
    ) -> Result<Value, HttpOrRpcError> {
        let resp = match self.post_json(payload) {
            Ok(r) => r,
            Err(e) => {
                // 仅在明确属于建连/DNS 阶段错误时判为 known；超时或传输中断按 unknown 处理。
                let is_connect_err = matches!(
                    e,
                    ureq::Error::HostNotFound
                        | ureq::Error::ConnectionFailed
                        | ureq::Error::Tls(_)
                        | ureq::Error::BadUri(_)
                        | ureq::Error::TooManyRedirects
                );
                let msg = format!("MCP HTTP 请求失败（超时 {} 秒）：{e}", self.timeout.as_secs());
                return Err(HttpOrRpcError::Call(if is_connect_err {
                    CallError::known(msg)
                } else {
                    CallError::unknown(msg)
                }));
            }
        };

        let status = resp.status().as_u16();
        if status == 404 && self.session_id.is_some() && allow_session_retry {
            return Err(HttpOrRpcError::SessionExpired);
        }
        if (300..400).contains(&status) {
            return Err(HttpOrRpcError::Call(CallError::known(format!(
                "MCP HTTP 服务返回重定向（{status}），出于安全策略禁止跟随重定向"
            ))));
        }

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_string());
        }

        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let body_text = read_bounded_body(resp.into_body())
            .map_err(|e| HttpOrRpcError::Call(CallError::unknown(e)))?;

        if !(200..300).contains(&status) {
            let preview: String = body_text.chars().take(200).collect();
            return Err(HttpOrRpcError::Call(CallError::known(format!(
                "MCP HTTP 服务返回状态码 {status}：{preview}"
            ))));
        }

        if content_type.contains("text/event-stream") {
            let msg = parse_sse_response(&body_text, id)
                .map_err(|e| HttpOrRpcError::Call(CallError::known(e)))?;
            return parse_rpc_result(&msg).map_err(|e| HttpOrRpcError::Call(CallError::known(e)));
        }

        let msg: Value = serde_json::from_str(body_text.trim()).map_err(|e| {
            HttpOrRpcError::Call(CallError::known(format!("解析 MCP JSON 响应失败：{e}")))
        })?;
        parse_rpc_result(&msg).map_err(|e| HttpOrRpcError::Call(CallError::known(e)))
    }
}

fn read_bounded_body(body: ureq::Body) -> Result<String, String> {
    let mut reader = body.into_reader().take((MAX_RESPONSE_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    reader
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取 MCP HTTP 响应失败：{e}"))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(format!("MCP HTTP 响应超过 {MAX_RESPONSE_BYTES} 字节上限"));
    }
    String::from_utf8(bytes).map_err(|e| format!("MCP HTTP 响应不是有效的 UTF-8：{e}"))
}

/// 从 SSE 响应流中提取匹配 `id` 的 JSON-RPC 2.0 响应。
pub fn parse_sse_response(body: &str, expected_id: u64) -> Result<Value, String> {
    let mut data_lines: Vec<&str> = Vec::new();
    let flush = |lines: &mut Vec<&str>| -> Option<Value> {
        if lines.is_empty() {
            return None;
        }
        let joined = lines.join("\n");
        lines.clear();
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            return None;
        }
        let val: Value = serde_json::from_str(trimmed).ok()?;
        let obj = val.as_object()?;
        if obj.get("id").and_then(Value::as_u64) == Some(expected_id)
            && (obj.contains_key("result") || obj.contains_key("error"))
        {
            return Some(val);
        }
        None
    };

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(found) = flush(&mut data_lines) {
                return Ok(found);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    if let Some(found) = flush(&mut data_lines) {
        return Ok(found);
    }
    Err("MCP SSE 响应中未找到匹配的 JSON-RPC 结果".into())
}

fn parse_rpc_result(msg: &Value) -> Result<Value, String> {
    if let Some(err) = msg.get("error") {
        let code = err.get("code").and_then(Value::as_i64);
        let text = err
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return Err(match code {
            Some(c) => format!("MCP 错误 ({c})：{text}"),
            None => format!("MCP 错误：{text}"),
        });
    }
    msg.get("result")
        .cloned()
        .ok_or_else(|| "MCP 响应缺少 result 字段".into())
}
