//! Desktop 本机 MCP 服务配置、连接池、工具快照与执行集成。
//!
//! 配置保存在应用配置目录 `mcp-servers.json`（与 `desktop-tools.json` 一样列入敏感路径），
//! 环境变量与请求头的值绝不回显给前端，也不写入日志。

pub mod client;
pub mod schema;
pub mod stdio_store;

#[cfg(test)]
mod tests;

use super::{
    mutations,
    registry::{Risk, ToolEntry},
};
use client::{McpClient, RawMcpTool, TransportConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

const DEFAULT_TIMEOUT_SECS: u64 = 60;
const MIN_TIMEOUT_SECS: u64 = 1;
const MAX_TIMEOUT_SECS: u64 = 600;
const OP_CACHE_LIMIT: usize = 256;

const ALL_MODES: [&str; 3] = ["write_approval", "auto_review", "full_access"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    Stdio,
    Http,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct McpToolSnapshot {
    pub name: String,
    pub raw_name: String,
    pub description: String,
    pub parameters: Value,
    pub risk: Risk,
    #[serde(default)]
    pub read_only_hint: bool,
    pub revision: String,
    pub available: bool,
    #[serde(default)]
    pub unavailable_reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: McpTransport,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    /// 调用 `tools/call` 时自动注入到 `arguments` 的固定入参（仅存本机，覆盖同名模型参数）。
    #[serde(default)]
    pub default_args: serde_json::Map<String, Value>,
    /// 调用 `tools/call` 时自动并入 `_meta` 的固定元数据（不可覆盖 `ihub/operation_id`）。
    #[serde(default)]
    pub default_meta: serde_json::Map<String, Value>,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub tools: Vec<McpToolSnapshot>,
    #[serde(default)]
    pub last_refresh_at: Option<u64>,
    #[serde(default)]
    pub last_error: String,
}

fn default_true() -> bool {
    true
}

fn default_timeout_secs() -> u64 {
    DEFAULT_TIMEOUT_SECS
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct McpConfig {
    #[serde(default)]
    pub servers: Vec<McpServerConfig>,
}

/// 返回给前端的脱敏视图：仅返回环境变量与请求头的键名，不回显值。
#[derive(Clone, Debug, Serialize)]
pub struct McpServerView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env_keys: Vec<String>,
    pub url: String,
    pub header_keys: Vec<String>,
    pub default_args: serde_json::Map<String, Value>,
    pub default_meta: serde_json::Map<String, Value>,
    pub timeout_secs: u64,
    pub tools: Vec<McpToolSnapshot>,
    pub last_refresh_at: Option<u64>,
    pub last_error: String,
}

impl From<&McpServerConfig> for McpServerView {
    fn from(s: &McpServerConfig) -> Self {
        Self {
            id: s.id.clone(),
            name: s.name.clone(),
            enabled: s.enabled,
            transport: s.transport,
            command: s.command.clone(),
            args: s.args.clone(),
            cwd: s.cwd.clone(),
            env_keys: s.env.keys().cloned().collect(),
            url: s.url.clone(),
            header_keys: s.headers.keys().cloned().collect(),
            default_args: s.default_args.clone(),
            default_meta: s.default_meta.clone(),
            timeout_secs: s.timeout_secs,
            tools: s.tools.clone(),
            last_refresh_at: s.last_refresh_at,
            last_error: s.last_error.clone(),
        }
    }
}

/// 前端提交的敏感键值项：`value` 为 None 或空串时，编辑已有键沿用原值。
#[derive(Clone, Debug, Deserialize)]
pub struct SecretEntry {
    pub key: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct McpServerInput {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub transport: McpTransport,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub env: Vec<SecretEntry>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: Vec<SecretEntry>,
    #[serde(default)]
    pub default_args: Option<Value>,
    #[serde(default)]
    pub default_meta: Option<Value>,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
}

#[derive(Clone, Debug)]
pub struct ResolvedMcpTool {
    pub server: McpServerConfig,
    pub tool: McpToolSnapshot,
}

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

type ConnSlot = Arc<Mutex<Option<McpClient>>>;
static CONNECTIONS: LazyLock<Mutex<HashMap<String, ConnSlot>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

type CachedOutcome = std::result::Result<Value, String>;
static OP_CACHE: LazyLock<Mutex<VecDeque<(String, CachedOutcome)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::with_capacity(OP_CACHE_LIMIT)));

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(super::err)?
        .join("mcp-servers.json"))
}

pub fn load_config_from(path: &Path) -> Result<McpConfig, String> {
    if !path.try_exists().map_err(super::err)? {
        return Ok(McpConfig::default());
    }
    let bytes = fs::read(path).map_err(super::err)?;
    serde_json::from_slice(&bytes).map_err(|e| format!("读取 mcp-servers.json 失败：{e}"))
}

pub fn save_config_to(path: &Path, cfg: &McpConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(super::err)?;
    }
    let bytes = serde_json::to_vec_pretty(cfg).map_err(super::err)?;
    super::save(path, &bytes)
}

fn load_config(app: &tauri::AppHandle) -> Result<McpConfig, String> {
    let path = config_path(app)?;
    load_config_from(&path)
}

fn save_config(app: &tauri::AppHandle, cfg: &McpConfig) -> Result<(), String> {
    let path = config_path(app)?;
    save_config_to(&path, cfg)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn merge_secrets(
    entries: &[SecretEntry],
    existing: Option<&BTreeMap<String, String>>,
    label: &str,
) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for entry in entries {
        let key = entry.key.trim();
        if key.is_empty() {
            continue;
        }
        match entry.value.as_deref() {
            Some(v) if !v.is_empty() => {
                out.insert(key.to_string(), v.to_string());
            }
            _ => {
                if let Some(old) = existing.and_then(|m| m.get(key)) {
                    out.insert(key.to_string(), old.clone());
                } else {
                    return Err(format!("{label}「{key}」的值不能为空"));
                }
            }
        }
    }
    Ok(out)
}

pub fn build_server_config(
    input: McpServerInput,
    existing: Option<&McpServerConfig>,
) -> Result<McpServerConfig, String> {
    let id = input.id.trim().to_string();
    schema::validate_server_id(&id)?;
    let name = input.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 {
        return Err("服务名称长度须为 1–64 个字符".into());
    }
    if !(MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS).contains(&input.timeout_secs) {
        return Err(format!(
            "超时时间须在 {MIN_TIMEOUT_SECS}–{MAX_TIMEOUT_SECS} 秒之间"
        ));
    }

    let (command, args, cwd, env, url, headers) = match input.transport {
        McpTransport::Stdio => {
            let cmd = input.command.trim().to_string();
            if cmd.is_empty() {
                return Err("stdio 传输必须填写启动命令".into());
            }
            let env = merge_secrets(&input.env, existing.map(|s| &s.env), "环境变量")?;
            (
                cmd,
                input.args,
                input.cwd.trim().to_string(),
                env,
                String::new(),
                BTreeMap::new(),
            )
        }
        McpTransport::Http => {
            let url = input.url.trim().to_string();
            client::validate_http_url(&url)?;
            let headers = merge_secrets(&input.headers, existing.map(|s| &s.headers), "请求头")?;
            (
                String::new(),
                Vec::new(),
                String::new(),
                BTreeMap::new(),
                url,
                headers,
            )
        }
    };

    let mut tools = existing.map(|s| s.tools.clone()).unwrap_or_default();
    // 若服务名变更，重算工具描述前缀与 revision，避免快照与展示不一致。
    if existing.map(|s| s.name.as_str()) != Some(name.as_str()) {
        for tool in &mut tools {
            if tool.available {
                // 去掉旧前缀后重新拼装
                let raw_desc = strip_mcp_prefix(&tool.description);
                tool.description = schema::format_description(&name, raw_desc);
                tool.revision = schema::compute_revision(
                    &id,
                    &tool.raw_name,
                    &tool.description,
                    &tool.parameters,
                    tool.risk,
                );
            }
        }
    }

    let default_args = parse_json_object(input.default_args, "固定入参（default_args）")?;
    let default_meta = parse_json_object(input.default_meta, "固定元数据（default_meta）")?;

    Ok(McpServerConfig {
        id,
        name,
        enabled: input.enabled,
        transport: input.transport,
        command,
        args,
        cwd,
        env,
        url,
        headers,
        default_args,
        default_meta,
        timeout_secs: input.timeout_secs,
        tools,
        last_refresh_at: existing.and_then(|s| s.last_refresh_at),
        last_error: existing.map(|s| s.last_error.clone()).unwrap_or_default(),
    })
}

fn parse_json_object(raw: Option<Value>, label: &str) -> Result<serde_json::Map<String, Value>, String> {
    match raw {
        None | Some(Value::Null) => Ok(serde_json::Map::new()),
        Some(Value::Object(map)) => Ok(map),
        Some(_) => Err(format!("{label}必须是 JSON 对象")),
    }
}

fn strip_mcp_prefix(desc: &str) -> &str {
    if let Some(rest) = desc.strip_prefix("[MCP:") {
        if let Some(idx) = rest.find(']') {
            return rest[idx + 1..].trim_start();
        }
    }
    desc
}

fn transport_config(server: &McpServerConfig) -> TransportConfig {
    let timeout = Duration::from_secs(server.timeout_secs.clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS));
    match server.transport {
        McpTransport::Stdio => TransportConfig::Stdio {
            command: server.command.clone(),
            args: server.args.clone(),
            cwd: if server.cwd.trim().is_empty() {
                None
            } else {
                Some(server.cwd.clone())
            },
            env: server.env.clone(),
            timeout,
        },
        McpTransport::Http => TransportConfig::Http {
            url: server.url.clone(),
            headers: server.headers.clone(),
            timeout,
        },
    }
}

/// 将原始 MCP 工具列表转换为持久化快照，保留同 `raw_name` 的人工风险设定。
pub fn build_tool_snapshots(
    server_id: &str,
    server_name: &str,
    raw_tools: Vec<RawMcpTool>,
    previous: &[McpToolSnapshot],
) -> Vec<McpToolSnapshot> {
    let prev_risks: HashMap<&str, Risk> = previous
        .iter()
        .map(|t| (t.raw_name.as_str(), t.risk))
        .collect();

    let mut used_names: HashSet<String> = HashSet::new();
    let mut snapshots = Vec::with_capacity(raw_tools.len());

    for raw in raw_tools {
        let risk = prev_risks.get(raw.name.as_str()).copied().unwrap_or(Risk::Execute);
        let desc = schema::format_description(server_name, &raw.description);
        let mapped_name = match schema::map_tool_name(server_id, &raw.name) {
            Ok(name) => {
                if !used_names.insert(name.clone()) {
                    snapshots.push(McpToolSnapshot {
                        name: String::new(),
                        raw_name: raw.name,
                        description: desc,
                        parameters: Value::Null,
                        risk,
                        read_only_hint: raw.read_only_hint,
                        revision: String::new(),
                        available: false,
                        unavailable_reason: format!("映射后的工具名 {name} 与同一服务内其它工具冲突"),
                    });
                    continue;
                }
                name
            }
            Err(reason) => {
                snapshots.push(McpToolSnapshot {
                    name: String::new(),
                    raw_name: raw.name,
                    description: desc,
                    parameters: Value::Null,
                    risk,
                    read_only_hint: raw.read_only_hint,
                    revision: String::new(),
                    available: false,
                    unavailable_reason: reason,
                });
                continue;
            }
        };

        match schema::normalize_schema(raw.input_schema.as_ref()) {
            Ok(parameters) => {
                let revision =
                    schema::compute_revision(server_id, &raw.name, &desc, &parameters, risk);
                snapshots.push(McpToolSnapshot {
                    name: mapped_name,
                    raw_name: raw.name,
                    description: desc,
                    parameters,
                    risk,
                    read_only_hint: raw.read_only_hint,
                    revision,
                    available: true,
                    unavailable_reason: String::new(),
                });
            }
            Err(reason) => {
                snapshots.push(McpToolSnapshot {
                    name: mapped_name,
                    raw_name: raw.name,
                    description: desc,
                    parameters: Value::Null,
                    risk,
                    read_only_hint: raw.read_only_hint,
                    revision: String::new(),
                    available: false,
                    unavailable_reason: reason,
                });
            }
        }
    }
    snapshots
}

fn disconnect_server(server_id: &str) {
    let slot = CONNECTIONS
        .lock()
        .ok()
        .and_then(|mut map| map.remove(server_id));
    if let Some(slot) = slot {
        if let Ok(mut guard) = slot.lock() {
            *guard = None;
        }
    }
}

fn connection_slot(server_id: &str) -> Result<ConnSlot, String> {
    let mut map = CONNECTIONS
        .lock()
        .map_err(|_| "MCP 连接池锁已损坏".to_string())?;
    Ok(map
        .entry(server_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(None)))
        .clone())
}

/// 应用退出时清理全部 MCP 子进程与连接。
pub fn cleanup() {
    let slots: Vec<ConnSlot> = CONNECTIONS
        .lock()
        .map(|mut map| map.drain().map(|(_, v)| v).collect())
        .unwrap_or_default();
    for slot in slots {
        if let Ok(mut guard) = slot.lock() {
            *guard = None;
        }
    }
}

/// 导出所有已启用 MCP 服务的可用工具，供 `local_registry` 合并返回。
pub fn registry_entries_from(cfg: &McpConfig) -> Vec<ToolEntry> {
    let mut entries = Vec::new();
    for server in &cfg.servers {
        if !server.enabled {
            continue;
        }
        for tool in &server.tools {
            if !tool.available || tool.name.is_empty() {
                continue;
            }
            entries.push(ToolEntry {
                name: tool.name.clone(),
                description: tool.description.clone(),
                parameters: tool.parameters.clone(),
                risk: tool.risk,
                execution: "desktop".to_string(),
                revision: tool.revision.clone(),
                supported_modes: ALL_MODES.iter().map(|s| (*s).to_string()).collect(),
            });
        }
    }
    entries
}

pub fn registry_entries(app: &tauri::AppHandle) -> Result<Vec<ToolEntry>, String> {
    let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
    let cfg = load_config(app)?;
    Ok(registry_entries_from(&cfg))
}

pub fn find_tool_in(cfg: &McpConfig, mapped_name: &str) -> Option<ResolvedMcpTool> {
    for server in &cfg.servers {
        if !server.enabled {
            continue;
        }
        if let Some(tool) = server
            .tools
            .iter()
            .find(|t| t.available && t.name == mapped_name)
        {
            return Some(ResolvedMcpTool {
                server: server.clone(),
                tool: tool.clone(),
            });
        }
    }
    None
}

pub fn find_tool(app: &tauri::AppHandle, mapped_name: &str) -> Result<Option<ResolvedMcpTool>, String> {
    let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
    let cfg = load_config(app)?;
    Ok(find_tool_in(&cfg, mapped_name))
}

fn cache_get(event_id: &str) -> Option<CachedOutcome> {
    let guard = OP_CACHE.lock().ok()?;
    guard
        .iter()
        .rev()
        .find(|(id, _)| id == event_id)
        .map(|(_, outcome)| outcome.clone())
}

fn cache_put(event_id: &str, outcome: CachedOutcome) {
    if let Ok(mut guard) = OP_CACHE.lock() {
        if guard.len() >= OP_CACHE_LIMIT {
            guard.pop_front();
        }
        guard.push_back((event_id.to_string(), outcome));
    }
}

/// 执行 MCP 工具调用；支持按 `event_id` 进程内幂等缓存与非只读未知结果标记。
pub fn execute_tool(
    resolved: &ResolvedMcpTool,
    arguments: &Value,
    event_id: Option<&str>,
) -> Result<Value, String> {
    if let Some(eid) = event_id.filter(|s| !s.trim().is_empty()) {
        if let Some(cached) = cache_get(eid) {
            return cached;
        }
    }

    let slot = connection_slot(&resolved.server.id)?;
    let mut guard = slot
        .lock()
        .map_err(|_| "MCP 连接锁已损坏".to_string())?;

    let needs_connect = match guard.as_mut() {
        Some(client) => !client.is_alive(),
        None => true,
    };
    if needs_connect {
        *guard = None;
        let tcfg = transport_config(&resolved.server);
        let client = McpClient::connect(&tcfg)?;
        *guard = Some(client);
    }

    let outcome = match guard.as_mut().unwrap().call_tool(
        &resolved.server.id,
        &resolved.tool.raw_name,
        arguments,
        &resolved.server.default_args,
        &resolved.server.default_meta,
        event_id,
    ) {
        Ok(val) => Ok(val),
        Err(err) => {
            if err.unknown {
                // 传输断开或超时后丢弃旧连接，下次调用重新建立。
                *guard = None;
                if resolved.tool.risk != Risk::Read {
                    Err(format!("{} {}", mutations::UNKNOWN_PREFIX, err.message))
                } else {
                    Err(err.message)
                }
            } else {
                Err(err.message)
            }
        }
    };

    if let Some(eid) = event_id.filter(|s| !s.trim().is_empty()) {
        cache_put(eid, outcome.clone());
    }
    outcome
}

fn refresh_server_inner(app: &tauri::AppHandle, id: &str) -> Result<McpServerView, String> {
    let server = {
        let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
        let cfg = load_config(app)?;
        cfg.servers
            .into_iter()
            .find(|s| s.id == id)
            .ok_or_else(|| format!("未找到 MCP 服务：{id}"))?
    };

    disconnect_server(id);
    let tcfg = transport_config(&server);
    let fetch_result = (|| -> Result<Vec<RawMcpTool>, String> {
        let mut client = McpClient::connect(&tcfg)?;
        let tools = client.list_tools()?;
        // 刷新成功后缓存活跃连接，供后续执行复用。
        if let Ok(slot) = connection_slot(id) {
            if let Ok(mut guard) = slot.lock() {
                *guard = Some(client);
            }
        }
        Ok(tools)
    })();

    let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
    let mut cfg = load_config(app)?;
    let entry = cfg
        .servers
        .iter_mut()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("未找到 MCP 服务：{id}"))?;

    match fetch_result {
        Ok(raw_tools) => {
            entry.tools = build_tool_snapshots(&entry.id, &entry.name, raw_tools, &entry.tools);
            entry.last_refresh_at = Some(now_millis());
            entry.last_error.clear();
            let view = McpServerView::from(&*entry);
            save_config(app, &cfg)?;
            Ok(view)
        }
        Err(reason) => {
            entry.last_error = reason.clone();
            let _ = save_config(app, &cfg);
            Err(reason)
        }
    }
}

// ---------- Tauri Commands ----------

#[tauri::command]
pub async fn mcp_list_servers(app: tauri::AppHandle) -> Result<Vec<McpServerView>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
        let cfg = load_config(&app)?;
        Ok(cfg.servers.iter().map(McpServerView::from).collect())
    })
    .await
    .map_err(super::err)?
}

#[tauri::command]
pub async fn mcp_save_server(
    app: tauri::AppHandle,
    input: McpServerInput,
    refresh: bool,
) -> Result<McpServerView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let id = {
            let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
            let mut cfg = load_config(&app)?;
            let idx = cfg.servers.iter().position(|s| s.id == input.id.trim());
            let existing = idx.map(|i| &cfg.servers[i]);
            let next = build_server_config(input, existing)?;
            let id = next.id.clone();
            if let Some(i) = idx {
                cfg.servers[i] = next;
            } else {
                cfg.servers.push(next);
            }
            save_config(&app, &cfg)?;
            id
        };

        disconnect_server(&id);

        if refresh {
            let enabled = {
                let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
                load_config(&app)?
                    .servers
                    .into_iter()
                    .find(|s| s.id == id)
                    .map(|s| s.enabled)
                    .unwrap_or(false)
            };
            if enabled {
                return refresh_server_inner(&app, &id);
            }
        }

        let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
        let cfg = load_config(&app)?;
        let server = cfg
            .servers
            .iter()
            .find(|s| s.id == id)
            .ok_or_else(|| format!("未找到 MCP 服务：{id}"))?;
        Ok(McpServerView::from(server))
    })
    .await
    .map_err(super::err)?
}

#[tauri::command]
pub async fn mcp_refresh_server(
    app: tauri::AppHandle,
    id: String,
) -> Result<McpServerView, String> {
    tauri::async_runtime::spawn_blocking(move || refresh_server_inner(&app, id.trim()))
        .await
        .map_err(super::err)?
}

#[tauri::command]
pub async fn mcp_delete_server(
    app: tauri::AppHandle,
    id: String,
) -> Result<Vec<McpServerView>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = id.trim().to_string();
        disconnect_server(&trimmed);
        let removed_prefix = format!("mcp__{trimmed}__");
        let views = {
            let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
            let mut cfg = load_config(&app)?;
            let before = cfg.servers.len();
            cfg.servers.retain(|s| s.id != trimmed);
            if cfg.servers.len() == before {
                return Err(format!("未找到 MCP 服务：{trimmed}"));
            }
            save_config(&app, &cfg)?;
            cfg.servers.iter().map(McpServerView::from).collect()
        };
        // 同步清理 desktop-tools.json 中已开启的该服务工具开关。
        super::remove_tool_switches_with_prefix(&app, &removed_prefix)?;
        Ok(views)
    })
    .await
    .map_err(super::err)?
}

#[tauri::command]
pub async fn mcp_set_tool_risk(
    app: tauri::AppHandle,
    server_id: String,
    raw_name: String,
    risk: String,
) -> Result<McpServerView, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = Risk::parse(risk.trim())?;
        let _guard = CONFIG_LOCK.lock().map_err(super::err)?;
        let mut cfg = load_config(&app)?;
        let server = cfg
            .servers
            .iter_mut()
            .find(|s| s.id == server_id.trim())
            .ok_or_else(|| format!("未找到 MCP 服务：{server_id}"))?;
        let tool = server
            .tools
            .iter_mut()
            .find(|t| t.raw_name == raw_name)
            .ok_or_else(|| format!("未找到工具：{raw_name}"))?;
        tool.risk = parsed;
        if tool.available {
            tool.revision = schema::compute_revision(
                &server.id,
                &tool.raw_name,
                &tool.description,
                &tool.parameters,
                tool.risk,
            );
        }
        let view = McpServerView::from(&*server);
        save_config(&app, &cfg)?;
        Ok(view)
    })
    .await
    .map_err(super::err)?
}
