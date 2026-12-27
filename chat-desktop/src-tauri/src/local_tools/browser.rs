//! 内置浏览器工具（主窗口右侧分栏内嵌 Tauri 子 WebView，零额外内核包体增量）。
//!
//! 安全边界：
//! - 仅允许 `http://` / `https://` 公网可达 URL，拒绝 `file://`、`javascript:`、`data:`、回环、云元数据与私有网段；
//! - `on_navigation` 同样执行 URL 校验，阻止页面内重定向绕过；
//! - 绝不开启 `with_global_tauri`，JS 执行结果通过仅绑定 `127.0.0.1:0` 且带随机 token 的一次性回传桥返回 Rust。

use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{IpAddr, TcpListener},
    sync::{
        mpsc::{self, Sender},
        LazyLock, Mutex, OnceLock,
    },
    thread,
    time::Duration,
};
use tauri::{
    webview::WebviewBuilder, AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Webview,
    WebviewUrl,
};
use url::Url;
use uuid::Uuid;

const MAIN_WINDOW_LABEL: &str = "main";
const BROWSER_LABEL: &str = "ihub-browser";
pub const EVENT_BROWSER_STATE: &str = "browser://state";

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
const REVISION: &str = "browser-v1";
const DEFAULT_MAX_CHARS: usize = 6000;
const MAX_SNAPSHOT_CHARS: usize = 20000;
const MAX_INTERACTIVE_ELEMENTS: usize = 60;
const MAX_CALLBACK_BODY_BYTES: usize = 1 << 20; // 1 MiB
const EVAL_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize)]
struct BrowserStateEvent {
    open: bool,
    url: String,
}

static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static LAST_BOUNDS: LazyLock<Mutex<Option<BrowserBounds>>> = LazyLock::new(|| Mutex::new(None));
static LAST_URL: LazyLock<Mutex<String>> = LazyLock::new(|| Mutex::new(String::new()));

pub fn set_app_handle(app: AppHandle) {
    let _ = APP_HANDLE.set(app);
}

pub fn cleanup() {
    if let Some(app) = APP_HANDLE.get() {
        close_child_webview(app);
    }
}

fn app_handle() -> Result<&'static AppHandle> {
    APP_HANDLE
        .get()
        .ok_or_else(|| "内置浏览器尚未初始化".to_string())
}

fn emit_state(app: &AppHandle, open: bool, url: &str) {
    if let Ok(mut last) = LAST_URL.lock() {
        *last = if open { url.to_string() } else { String::new() };
    }
    let _ = app.emit(
        EVENT_BROWSER_STATE,
        BrowserStateEvent {
            open,
            url: url.to_string(),
        },
    );
}

// ---------- 安全 URL 校验 ----------

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                // CGNAT 100.64.0.0/10
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // ULA fc00::/7
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                // Link-local fe80::/10
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                // IPv4-mapped IPv6
                || v6
                    .to_ipv4_mapped()
                    .map(|v4| is_blocked_ip(IpAddr::V4(v4)))
                    .unwrap_or(false)
        }
    }
}

pub fn validate_browser_url(raw: &str) -> Result<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL 不能为空".into());
    }
    let url = Url::parse(trimmed).map_err(|e| format!("URL 格式无效：{e}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(format!("内置浏览器不支持该协议：{other}（仅允许 http/https）")),
    }
    let host = url
        .host_str()
        .ok_or_else(|| "URL 缺少主机名".to_string())?
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host == "metadata.google.internal"
    {
        return Err(format!("禁止在内置浏览器中访问本地或内部地址：{host}"));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(format!("禁止在内置浏览器中访问受限网段：{ip}"));
        }
    }
    Ok(url)
}

// ---------- 本机随机端口回传桥接 ----------

struct HttpBridge {
    port: u16,
    token: String,
    pending: std::sync::Arc<Mutex<HashMap<String, Sender<Value>>>>,
}

static HTTP_BRIDGE: LazyLock<Result<HttpBridge>> = LazyLock::new(|| {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("启动浏览器回传通道失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取回传端口失败：{e}"))?
        .port();
    let token = Uuid::new_v4().simple().to_string();
    let pending = std::sync::Arc::new(Mutex::new(HashMap::<String, Sender<Value>>::new()));
    let pending_bg = std::sync::Arc::clone(&pending);
    let token_bg = token.clone();
    thread::Builder::new()
        .name("ihub-browser-bridge".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                handle_callback(&mut stream, &token_bg, &pending_bg);
            }
        })
        .map_err(|e| format!("启动回传监听线程失败：{e}"))?;
    Ok(HttpBridge {
        port,
        token,
        pending,
    })
});

fn parse_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        let v = it.next().unwrap_or("");
        if k == key {
            return Some(v.to_string());
        }
    }
    None
}

fn handle_callback(
    stream: &mut std::net::TcpStream,
    expected_token: &str,
    pending: &std::sync::Arc<Mutex<HashMap<String, Sender<Value>>>>,
) {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let hdr = String::from_utf8_lossy(&buf[..pos]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length
                        || buf.len() > MAX_CALLBACK_BODY_BYTES + end
                    {
                        break;
                    }
                }
                if buf.len() > MAX_CALLBACK_BODY_BYTES + 16384 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let Some(end) = header_end else {
        return;
    };
    let hdr = String::from_utf8_lossy(&buf[..end]);
    let first_line = hdr.lines().next().unwrap_or("");
    let target = first_line.split_whitespace().nth(1).unwrap_or("");
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
    let token = parse_query_param(query, "t").unwrap_or_default();
    let req_id = parse_query_param(query, "id").unwrap_or_default();

    let status_line = if token != expected_token || req_id.is_empty() {
        "HTTP/1.1 403 Forbidden\r\n"
    } else {
        let body_end = (end + content_length).min(buf.len());
        let body = &buf[end..body_end];
        if let Ok(val) = serde_json::from_slice::<Value>(body) {
            if let Ok(mut map) = pending.lock() {
                if let Some(tx) = map.remove(&req_id) {
                    let _ = tx.send(val);
                }
            }
        }
        "HTTP/1.1 200 OK\r\n"
    };
    let resp = format!(
        "{status_line}Access-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn eval_and_wait(wv: &Webview, body_js: &str) -> Result<Value> {
    let bridge = match &*HTTP_BRIDGE {
        Ok(b) => b,
        Err(e) => return Err(e.clone()),
    };
    let req_id = Uuid::new_v4().simple().to_string();
    let (tx, rx) = mpsc::channel();
    {
        let mut map = bridge.pending.lock().map_err(err)?;
        map.insert(req_id.clone(), tx);
    }
    let callback_url = format!(
        "http://127.0.0.1:{}/cb?id={}&t={}",
        bridge.port, req_id, bridge.token
    );
    let script = format!(
        r#"(function() {{
  const __send = (payload) => {{
    try {{
      fetch({callback_url:?}, {{
        method: 'POST',
        mode: 'no-cors',
        headers: {{ 'Content-Type': 'text/plain' }},
        body: JSON.stringify(payload)
      }}).catch(() => {{}});
    }} catch (e) {{}}
  }};
  try {{
    const __res = (function() {{ {body_js} }})();
    __send({{ ok: true, data: __res === undefined ? null : __res }});
  }} catch (e) {{
    __send({{ ok: false, error: String(e && e.message ? e.message : e) }});
  }}
}})();"#,
    );
    if let Err(e) = wv.eval(&script) {
        if let Ok(mut map) = bridge.pending.lock() {
            map.remove(&req_id);
        }
        return Err(format!("向内置浏览器注入脚本失败：{e}"));
    }
    match rx.recv_timeout(EVAL_TIMEOUT) {
        Ok(val) => {
            if val.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(val.get("data").cloned().unwrap_or(Value::Null))
            } else {
                let msg = val
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("脚本执行失败");
                Err(msg.to_string())
            }
        }
        Err(_) => {
            if let Ok(mut map) = bridge.pending.lock() {
                map.remove(&req_id);
            }
            Err("等待内置浏览器响应超时（目标网页可能存在严格 CSP 或尚未加载完成）".into())
        }
    }
}

// ---------- 内嵌子 WebView 管理 ----------

fn default_bounds(app: &AppHandle) -> BrowserBounds {
    if let Ok(guard) = LAST_BOUNDS.lock() {
        if let Some(b) = guard.as_ref() {
            if b.width >= 50.0 && b.height >= 50.0 {
                return b.clone();
            }
        }
    }
    if let Some(win) = app.get_window(MAIN_WINDOW_LABEL) {
        if let (Ok(size), Ok(scale)) = (win.inner_size(), win.scale_factor()) {
            let w = size.width as f64 / scale;
            let h = size.height as f64 / scale;
            let panel_w = (w * 0.48).clamp(380.0, w * 0.65);
            return BrowserBounds {
                x: (w - panel_w).max(0.0),
                y: 88.0,
                width: panel_w.max(200.0),
                height: (h - 88.0).max(200.0),
            };
        }
    }
    BrowserBounds {
        x: 640.0,
        y: 88.0,
        width: 560.0,
        height: 640.0,
    }
}

fn ensure_child_webview(
    app: &AppHandle,
    url: Url,
    bounds: Option<BrowserBounds>,
) -> Result<Webview> {
    if let Some(b) = bounds.clone() {
        if b.width >= 20.0 && b.height >= 20.0 {
            if let Ok(mut guard) = LAST_BOUNDS.lock() {
                *guard = Some(b);
            }
        }
    }
    if let Some(wv) = app.get_webview(BROWSER_LABEL) {
        wv.navigate(url.clone())
            .map_err(|e| format!("内置浏览器跳转失败：{e}"))?;
        if let Some(b) = bounds {
            if b.width >= 20.0 && b.height >= 20.0 {
                let _ = wv.set_position(LogicalPosition::new(b.x, b.y));
                let _ = wv.set_size(LogicalSize::new(b.width, b.height));
            }
        }
        let _ = wv.show();
        emit_state(app, true, url.as_str());
        return Ok(wv);
    }

    let main_win = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "未找到主窗口，无法创建内嵌浏览器".to_string())?;
    let b = default_bounds(app);
    let app_for_nav = app.clone();
    let builder = WebviewBuilder::new(BROWSER_LABEL, WebviewUrl::External(url.clone()))
        .on_navigation(move |target| {
            let allowed = validate_browser_url(target.as_str()).is_ok();
            if allowed {
                emit_state(&app_for_nav, true, target.as_str());
            }
            allowed
        });
    let wv = main_win
        .add_child(
            builder,
            LogicalPosition::new(b.x, b.y),
            LogicalSize::new(b.width, b.height),
        )
        .map_err(|e| format!("创建内嵌浏览器视图失败：{e}"))?;
    emit_state(app, true, url.as_str());
    Ok(wv)
}

fn existing_child_webview(app: &AppHandle) -> Result<Webview> {
    app.get_webview(BROWSER_LABEL)
        .ok_or_else(|| "内置浏览器尚未打开，请先调用 browser_open".to_string())
}

fn close_child_webview(app: &AppHandle) {
    if let Some(wv) = app.get_webview(BROWSER_LABEL) {
        let _ = wv.close();
    }
    emit_state(app, false, "");
}

// ---------- 前端分栏控制命令 ----------

#[tauri::command]
pub fn browser_nav_open(
    app: AppHandle,
    url: String,
    bounds: Option<BrowserBounds>,
) -> Result<String> {
    let parsed = validate_browser_url(&url)?;
    ensure_child_webview(&app, parsed.clone(), bounds)?;
    Ok(parsed.to_string())
}

#[tauri::command]
pub fn browser_set_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<()> {
    if width >= 20.0 && height >= 20.0 {
        if let Ok(mut guard) = LAST_BOUNDS.lock() {
            *guard = Some(BrowserBounds {
                x,
                y,
                width,
                height,
            });
        }
    }
    let Some(wv) = app.get_webview(BROWSER_LABEL) else {
        return Ok(());
    };
    if !visible || width < 20.0 || height < 20.0 {
        let _ = wv.hide();
        return Ok(());
    }
    let _ = wv.set_position(LogicalPosition::new(x, y));
    let _ = wv.set_size(LogicalSize::new(width, height));
    let _ = wv.show();
    Ok(())
}

#[tauri::command]
pub fn browser_go_back(app: AppHandle) -> Result<()> {
    let wv = existing_child_webview(&app)?;
    wv.eval("history.back();")
        .map_err(|e| format!("后退失败：{e}"))
}

#[tauri::command]
pub fn browser_go_forward(app: AppHandle) -> Result<()> {
    let wv = existing_child_webview(&app)?;
    wv.eval("history.forward();")
        .map_err(|e| format!("前进失败：{e}"))
}

#[tauri::command]
pub fn browser_reload(app: AppHandle) -> Result<()> {
    let wv = existing_child_webview(&app)?;
    wv.eval("location.reload();")
        .map_err(|e| format!("刷新失败：{e}"))
}

#[tauri::command]
pub fn browser_panel_close(app: AppHandle) -> Result<()> {
    close_child_webview(&app);
    Ok(())
}

// ---------- 6 个大模型基础工具实现 ----------

fn browser_open(ctx: &Context) -> Result<Value> {
    let raw_url = field(&ctx.call.arguments, "url")?;
    let url = validate_browser_url(raw_url)?;
    let app = app_handle()?;
    let wv = ensure_child_webview(app, url.clone(), None)?;
    thread::sleep(Duration::from_millis(800));
    let current = wv
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| url.to_string());
    Ok(json!({
        "opened": true,
        "url": current,
        "hint": "已在右侧分栏内嵌浏览器打开，可继续调用 browser_snapshot 读取页面内容与元素编号。"
    }))
}

fn browser_snapshot(ctx: &Context) -> Result<Value> {
    let app = app_handle()?;
    let wv = existing_child_webview(app)?;
    let max_chars = ctx.call.arguments["max_chars"]
        .as_u64()
        .map(|v| (v as usize).clamp(500, MAX_SNAPSHOT_CHARS))
        .unwrap_or(DEFAULT_MAX_CHARS);
    let js = format!(
        r#"
const maxChars = {max_chars};
const maxElems = {MAX_INTERACTIVE_ELEMENTS};
const text = ((document.body && document.body.innerText) || '')
  .replace(/\n{{3,}}/g, '\n\n')
  .trim()
  .slice(0, maxChars);
const selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"]';
const nodes = Array.from(document.querySelectorAll(selector));
const elements = [];
for (const el of nodes) {{
  if (elements.length >= maxElems) break;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) continue;
  const style = window.getComputedStyle(el);
  if (style.visibility === 'hidden' || style.display === 'none') continue;
  const ref = elements.length + 1;
  el.setAttribute('data-ihub-ref', String(ref));
  const tag = (el.tagName || '').toLowerCase();
  const type = el.getAttribute('type') || '';
  const label = (
    el.getAttribute('aria-label') ||
    el.getAttribute('placeholder') ||
    el.getAttribute('title') ||
    el.innerText ||
    el.getAttribute('value') ||
    el.getAttribute('name') ||
    ''
  ).replace(/\s+/g, ' ').trim().slice(0, 80);
  const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 120) : '';
  elements.push({{ ref, tag, ...(type ? {{ type }} : {{}}), ...(label ? {{ label }} : {{}}), ...(href ? {{ href }} : {{}}) }});
}}
return {{
  url: location.href,
  title: document.title || '',
  text,
  elements,
  truncated: ((document.body && document.body.innerText) || '').length > maxChars,
}};
"#
    );
    eval_and_wait(&wv, &js)
}

fn target_element_js(args: &Value) -> Result<String> {
    if let Some(ref_id) = args["ref"].as_u64() {
        if ref_id == 0 {
            return Err("ref 必须大于 0".into());
        }
        return Ok(format!(
            "const el = document.querySelector('[data-ihub-ref=\"{ref_id}\"]');"
        ));
    }
    if let Some(sel) = args["selector"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(format!("const el = document.querySelector({sel:?});"));
    }
    Err("请提供 ref（来自 browser_snapshot）或 CSS selector".into())
}

fn browser_click(ctx: &Context) -> Result<Value> {
    let app = app_handle()?;
    let wv = existing_child_webview(app)?;
    let find_js = target_element_js(&ctx.call.arguments)?;
    let js = format!(
        r#"
{find_js}
if (!el) throw new Error('未找到目标元素，请重新调用 browser_snapshot 获取最新编号');
el.scrollIntoView({{ block: 'center', inline: 'center' }});
el.click();
return {{ clicked: true, tag: (el.tagName || '').toLowerCase(), url: location.href }};
"#
    );
    eval_and_wait(&wv, &js)
}

fn browser_type(ctx: &Context) -> Result<Value> {
    let app = app_handle()?;
    let wv = existing_child_webview(app)?;
    let find_js = target_element_js(&ctx.call.arguments)?;
    let text = ctx.call.arguments["text"]
        .as_str()
        .ok_or_else(|| "缺少 text 参数".to_string())?;
    let submit = ctx.call.arguments["submit"].as_bool().unwrap_or(false);
    let js = format!(
        r#"
{find_js}
if (!el) throw new Error('未找到目标输入框，请重新调用 browser_snapshot 获取最新编号');
el.scrollIntoView({{ block: 'center', inline: 'center' }});
el.focus();
const val = {text:?};
if (el.isContentEditable) {{
  el.textContent = val;
}} else {{
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, val); else el.value = val;
}}
el.dispatchEvent(new Event('input', {{ bubbles: true }}));
el.dispatchEvent(new Event('change', {{ bubbles: true }}));
if ({submit}) {{
  const form = el.form || el.closest('form');
  if (form && typeof form.requestSubmit === 'function') {{
    form.requestSubmit();
  }} else if (form) {{
    form.submit();
  }} else {{
    el.dispatchEvent(new KeyboardEvent('keydown', {{ key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }}));
  }}
}}
return {{ typed: true, length: val.length, submitted: {submit}, url: location.href }};
"#
    );
    eval_and_wait(&wv, &js)
}

fn browser_scroll(ctx: &Context) -> Result<Value> {
    let app = app_handle()?;
    let wv = existing_child_webview(app)?;
    let direction = ctx.call.arguments["direction"]
        .as_str()
        .unwrap_or("down")
        .trim()
        .to_ascii_lowercase();
    let amount = ctx.call.arguments["amount"]
        .as_i64()
        .unwrap_or(700)
        .clamp(100, 3000);
    let dy = match direction.as_str() {
        "up" => -amount,
        "down" => amount,
        _ => return Err("direction 仅支持 up 或 down".into()),
    };
    let js = format!(
        r#"
window.scrollBy({{ top: {dy}, behavior: 'instant' }});
return {{
  scrolled: true,
  scrollY: Math.round(window.scrollY || 0),
  maxScrollY: Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - window.innerHeight)),
}};
"#
    );
    eval_and_wait(&wv, &js)
}

fn browser_close(_ctx: &Context) -> Result<Value> {
    let app = app_handle()?;
    let existed = app.get_webview(BROWSER_LABEL).is_some();
    close_child_webview(app);
    Ok(json!({ "closed": existed }))
}

pub fn tools() -> Vec<Tool> {
    vec![
        Tool {
            name: "browser_open",
            description: "在主窗口右侧分栏内嵌浏览器中打开或跳转到指定公网 HTTP/HTTPS 网页。",
            parameters: json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "要打开的 http:// 或 https:// 网址" }
                },
                "required": ["url"],
                "additionalProperties": false
            }),
            risk: Risk::Read,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_open,
        },
        Tool {
            name: "browser_snapshot",
            description: "读取内置浏览器当前页面的标题、URL、可见文本以及带编号的可交互元素清单（ref）。",
            parameters: json!({
                "type": "object",
                "properties": {
                    "max_chars": { "type": "integer", "description": "最大返回正文字符数，默认 6000，上限 20000" }
                },
                "additionalProperties": false
            }),
            risk: Risk::Read,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_snapshot,
        },
        Tool {
            name: "browser_click",
            description: "点击内置浏览器页面上的元素（优先使用 browser_snapshot 返回的 ref 编号，或 CSS selector）。",
            parameters: json!({
                "type": "object",
                "properties": {
                    "ref": { "type": "integer", "description": "browser_snapshot 返回的元素编号" },
                    "selector": { "type": "string", "description": "备用 CSS 选择器" }
                },
                "additionalProperties": false
            }),
            risk: Risk::Write,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_click,
        },
        Tool {
            name: "browser_type",
            description: "向内置浏览器页面中的输入框填入文本（可选 submit 回车/提交表单）。",
            parameters: json!({
                "type": "object",
                "properties": {
                    "ref": { "type": "integer", "description": "browser_snapshot 返回的输入框编号" },
                    "selector": { "type": "string", "description": "备用 CSS 选择器" },
                    "text": { "type": "string", "description": "要输入的文本内容" },
                    "submit": { "type": "boolean", "description": "输入后是否提交表单或按回车，默认 false" }
                },
                "required": ["text"],
                "additionalProperties": false
            }),
            risk: Risk::Write,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_type,
        },
        Tool {
            name: "browser_scroll",
            description: "在内置浏览器页面中向上或向下滚动。",
            parameters: json!({
                "type": "object",
                "properties": {
                    "direction": { "type": "string", "enum": ["up", "down"], "description": "滚动方向" },
                    "amount": { "type": "integer", "description": "滚动像素距离，默认 700" }
                },
                "required": ["direction"],
                "additionalProperties": false
            }),
            risk: Risk::Read,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_scroll,
        },
        Tool {
            name: "browser_close",
            description: "关闭内置浏览器分栏并释放资源。",
            parameters: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            risk: Risk::Read,
            execution: "desktop",
            revision: REVISION,
            supported_modes: ALL_MODES,
            path_rule: PathRule::None,
            execute: browser_close,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_browser_url_allows_public_http_https() {
        assert!(validate_browser_url("https://example.com/path?a=1").is_ok());
        assert!(validate_browser_url("http://93.184.216.34/").is_ok());
    }

    #[test]
    fn validate_browser_url_blocks_sensitive_targets() {
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "http://localhost:8080/",
            "http://127.0.0.1:8101/internal",
            "http://169.254.169.254/latest/meta-data/",
            "https://192.168.1.1/",
            "https://10.0.0.1/",
            "https://172.16.0.1/",
            "http://[::1]:8080/",
        ] {
            assert!(validate_browser_url(bad).is_err(), "should block {bad}");
        }
    }

    #[test]
    fn tools_register_all_six_with_expected_risks() {
        let list = tools();
        let names: Vec<_> = list.iter().map(|t| (t.name, t.risk, t.execution)).collect();
        assert_eq!(
            names,
            vec![
                ("browser_open", Risk::Read, "desktop"),
                ("browser_snapshot", Risk::Read, "desktop"),
                ("browser_click", Risk::Write, "desktop"),
                ("browser_type", Risk::Write, "desktop"),
                ("browser_scroll", Risk::Read, "desktop"),
                ("browser_close", Risk::Read, "desktop"),
            ]
        );
    }
}
