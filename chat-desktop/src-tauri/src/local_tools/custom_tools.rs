//! 本机自定义 CLI 可执行工具（托管于 `app_config_dir()/tools/`，元数据存 `custom-tools.json`）。
//!
//! 与 stdio MCP 的区别：普通可执行程序不提供 MCP 协议，需要用户配置名称、描述、参数模板与风险等级。
//! 运行时按参数数组直接启动子进程（绝不经 shell 拼接），返回 exit_code / stdout / stderr。

use super::{
    err, link, load,
    registry::{Risk, ToolEntry},
    save, Call, Result,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

const ALLOWED_EXTS: &[&str] = &["exe", "cmd", "bat", "ps1", "com", "bin", "sh"];
const ALL_MODES: [&str; 3] = ["write_approval", "auto_review", "full_access"];
const DEFAULT_TIMEOUT_SECS: u64 = 60;
const MIN_TIMEOUT_SECS: u64 = 1;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_STREAM_BYTES: usize = 32 * 1024;
static CONFIG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CustomToolConfig {
    pub id: String,
    pub label: String,
    pub description: String,
    pub binary_path: String,
    #[serde(default)]
    pub args_template: Vec<String>,
    #[serde(default)]
    pub parameters_schema: Option<Value>,
    pub risk: Risk,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub revision: String,
}

fn default_timeout() -> u64 {
    DEFAULT_TIMEOUT_SECS
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct CustomToolsFile {
    #[serde(default)]
    tools: Vec<CustomToolConfig>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CustomToolInput {
    pub id: String,
    pub label: String,
    pub description: String,
    pub binary_path: String,
    #[serde(default)]
    pub args_template: Vec<String>,
    #[serde(default)]
    pub parameters_schema: Option<Value>,
    pub risk: String,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub cwd: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct CustomBinaryImportResult {
    /// `"imported"` 或 `"conflict"`
    pub status: String,
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub suggested_name: String,
}

pub fn tools_dir(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(app.path().app_config_dir().map_err(err)?.join("tools"))
}

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(err)?
        .join("custom-tools.json"))
}

pub fn full_tool_name(id: &str) -> String {
    format!("custom__{id}")
}

fn validate_id(id: &str) -> Result<String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("工具标识长度须为 1–32 个字符".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("工具标识仅支持字母、数字、下划线和短横线".into());
    }
    Ok(trimmed.to_string())
}

fn validate_file_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("文件名不能为空".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return Err("文件名不能包含路径分隔符或盘符".into());
    }
    let path = Path::new(trimmed);
    let mut comps = path.components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return Err("文件名无效".into()),
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if cfg!(windows) && !ALLOWED_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持的可执行文件后缀，仅允许：{}",
            ALLOWED_EXTS.join(" / ")
        ));
    }
    Ok(trimmed.to_string())
}

fn suggest_unique_name(dir: &Path, desired: &str) -> String {
    let p = Path::new(desired);
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("tool");
    let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
    for idx in 2..1000 {
        let candidate = if ext.is_empty() {
            format!("{stem}-{idx}")
        } else {
            format!("{stem}-{idx}.{ext}")
        };
        if !dir.join(&candidate).exists() {
            return candidate;
        }
    }
    if ext.is_empty() {
        format!("{stem}-copy")
    } else {
        format!("{stem}-copy.{ext}")
    }
}

fn extract_placeholders(args_template: &[String]) -> Vec<String> {
    let mut names = BTreeSet::new();
    for item in args_template {
        let mut rest = item.as_str();
        while let Some(start) = rest.find("{{") {
            let after = &rest[start + 2..];
            if let Some(end) = after.find("}}") {
                let key = after[..end].trim();
                if !key.is_empty()
                    && key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_')
                {
                    names.insert(key.to_string());
                }
                rest = &after[end + 2..];
            } else {
                break;
            }
        }
    }
    names.into_iter().collect()
}

fn effective_schema(cfg: &CustomToolConfig) -> Value {
    if let Some(schema) = &cfg.parameters_schema {
        if schema.is_object() {
            return schema.clone();
        }
    }
    let keys = extract_placeholders(&cfg.args_template);
    let mut props = serde_json::Map::new();
    for k in &keys {
        props.insert(k.clone(), json!({ "type": "string" }));
    }
    json!({
        "type": "object",
        "properties": Value::Object(props),
        "required": keys,
        "additionalProperties": false
    })
}

fn compute_revision(cfg: &CustomToolConfig) -> String {
    let mut hasher = Sha256::new();
    let payload = json!({
        "id": cfg.id,
        "description": cfg.description,
        "binary_path": cfg.binary_path,
        "args_template": cfg.args_template,
        "parameters": effective_schema(cfg),
        "risk": cfg.risk,
    });
    hasher.update(payload.to_string().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest.iter() {
        hex.push_str(&format!("{b:02x}"));
    }
    format!("ct-{}", &hex[..16])
}

fn load_file(app: &tauri::AppHandle) -> Result<CustomToolsFile> {
    let path = config_path(app)?;
    if !path.try_exists().map_err(err)? {
        return Ok(CustomToolsFile::default());
    }
    let bytes = fs::read(&path).map_err(err)?;
    serde_json::from_slice(&bytes).map_err(|e| format!("读取 custom-tools.json 失败：{e}"))
}

fn save_file(app: &tauri::AppHandle, data: &CustomToolsFile) -> Result<()> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    let bytes = serde_json::to_vec_pretty(data).map_err(err)?;
    save(&path, &bytes)
}

pub fn registry_entries(app: &tauri::AppHandle) -> Result<Vec<ToolEntry>> {
    let data = load_file(app)?;
    Ok(data
        .tools
        .into_iter()
        .map(|tool| {
            let params = effective_schema(&tool);
            let rev = if tool.revision.is_empty() {
                compute_revision(&tool)
            } else {
                tool.revision
            };
            ToolEntry {
                name: full_tool_name(&tool.id),
                description: tool.description,
                parameters: params,
                risk: tool.risk,
                execution: "desktop".into(),
                revision: rev,
                supported_modes: ALL_MODES.iter().map(|s| (*s).to_string()).collect(),
            }
        })
        .collect())
}

pub fn find_tool(app: &tauri::AppHandle, name: &str) -> Result<Option<CustomToolConfig>> {
    let Some(id) = name.strip_prefix("custom__") else {
        return Ok(None);
    };
    let data = load_file(app)?;
    Ok(data.tools.into_iter().find(|t| t.id == id))
}

fn render_arg(template: &str, args: &Value) -> Result<String> {
    let mut out = String::new();
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return Ok(out);
        };
        let key = after[..end].trim();
        let val = &args[key];
        if val.is_null() {
            return Err(format!("缺少必填参数：{key}"));
        }
        let s = match val {
            Value::String(s) => s.clone(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            other => other.to_string(),
        };
        out.push_str(&s);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

fn read_capped<R: Read>(mut reader: R) -> String {
    let mut buf = vec![0u8; MAX_STREAM_BYTES + 1];
    let mut total = 0usize;
    loop {
        match reader.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if total >= buf.len() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let truncated = total > MAX_STREAM_BYTES;
    let slice = &buf[..total.min(MAX_STREAM_BYTES)];
    let mut text = String::from_utf8_lossy(slice).to_string();
    if truncated {
        text.push_str("\n…（输出已截断）");
    }
    text
}

pub fn execute_tool(tool: &CustomToolConfig, call: &Call, default_cwd: &Path) -> Result<Value> {
    let binary = PathBuf::from(tool.binary_path.trim());
    if !binary.is_file() {
        return Err(format!("自定义工具可执行文件不存在：{}", tool.binary_path));
    }
    let mut rendered_args = Vec::with_capacity(tool.args_template.len());
    for tpl in &tool.args_template {
        rendered_args.push(render_arg(tpl, &call.arguments)?);
    }

    let mut cmd = Command::new(&binary);
    cmd.args(&rendered_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !tool.cwd.trim().is_empty() {
        let dir = PathBuf::from(tool.cwd.trim());
        if dir.is_dir() {
            cmd.current_dir(dir);
        }
    } else if default_cwd.is_dir() {
        cmd.current_dir(default_cwd);
    }

    let started = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("启动自定义工具失败：{e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_handle = thread::spawn(move || stdout.map(read_capped).unwrap_or_default());
    let err_handle = thread::spawn(move || stderr.map(read_capped).unwrap_or_default());

    let timeout = Duration::from_secs(tool.timeout_secs.clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS));
    let status = loop {
        if let Some(st) = child.try_wait().map_err(err)? {
            break st;
        }
        if started.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("自定义工具执行超时（>{}s）", timeout.as_secs()));
        }
        thread::sleep(Duration::from_millis(25));
    };

    let out_text = out_handle.join().unwrap_or_default();
    let err_text = err_handle.join().unwrap_or_default();
    let code = status.code().unwrap_or(-1);
    Ok(json!({
        "tool": full_tool_name(&tool.id),
        "exit_code": code,
        "ok": status.success(),
        "stdout": out_text,
        "stderr": err_text,
        "duration_ms": started.elapsed().as_millis() as u64,
    }))
}

#[tauri::command]
pub fn custom_tool_list(app: tauri::AppHandle) -> Result<Vec<CustomToolConfig>> {
    Ok(load_file(&app)?.tools)
}

#[tauri::command]
pub fn custom_tool_save(
    app: tauri::AppHandle,
    input: CustomToolInput,
) -> Result<Vec<CustomToolConfig>> {
    let id = validate_id(&input.id)?;
    let label = input.label.trim().to_string();
    if label.is_empty() || label.chars().count() > 64 {
        return Err("工具名称长度须为 1–64 个字符".into());
    }
    let description = input.description.trim().to_string();
    if description.is_empty() {
        return Err("请填写工具描述（模型据此判断何时调用）".into());
    }
    let binary_path = input.binary_path.trim().to_string();
    if binary_path.is_empty() || !Path::new(&binary_path).is_file() {
        return Err("可执行程序不存在，请先导入或填写有效绝对路径".into());
    }
    let risk = Risk::parse(input.risk.trim())?;
    let timeout_secs = input.timeout_secs.clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS);
    if let Some(schema) = &input.parameters_schema {
        if !schema.is_object() {
            return Err("参数 Schema 必须是 JSON 对象".into());
        }
    }

    let mut cfg = CustomToolConfig {
        id: id.clone(),
        label,
        description,
        binary_path,
        args_template: input.args_template,
        parameters_schema: input.parameters_schema,
        risk,
        timeout_secs,
        cwd: input.cwd.trim().to_string(),
        revision: String::new(),
    };
    cfg.revision = compute_revision(&cfg);

    let _guard = CONFIG_LOCK.lock().map_err(err)?;
    let mut file = load_file(&app)?;
    if let Some(pos) = file.tools.iter().position(|t| t.id == id) {
        file.tools[pos] = cfg;
    } else {
        file.tools.push(cfg);
    }
    save_file(&app, &file)?;
    Ok(file.tools)
}

#[tauri::command]
pub fn custom_tool_delete(
    app: tauri::AppHandle,
    id: String,
    delete_binary: Option<bool>,
) -> Result<Vec<CustomToolConfig>> {
    let trimmed = id.trim();
    let removed_bin = {
        let _guard = CONFIG_LOCK.lock().map_err(err)?;
        let mut file = load_file(&app)?;
        let pos = file
            .tools
            .iter()
            .position(|t| t.id == trimmed)
            .ok_or_else(|| format!("未找到自定义工具：{trimmed}"))?;
        let removed = file.tools.remove(pos);
        save_file(&app, &file)?;
        if delete_binary.unwrap_or(false) {
            Some(removed.binary_path)
        } else {
            None
        }
    };
    super::remove_tool_switches_with_prefix(&app, &full_tool_name(trimmed))?;
    if let Some(bin_path) = removed_bin {
        let _ = delete_managed_binary(&app, &bin_path);
    }
    Ok(load_file(&app)?.tools)
}

fn delete_managed_binary(app: &tauri::AppHandle, target_path: &str) -> Result<()> {
    let dir = tools_dir(app)?;
    let raw = PathBuf::from(target_path.trim());
    if !raw.try_exists().map_err(err)? || !dir.exists() {
        return Ok(());
    }
    let dir_canon = fs::canonicalize(&dir).map_err(err)?;
    let target_canon = fs::canonicalize(&raw).map_err(err)?;
    if !target_canon.starts_with(&dir_canon) || target_canon == dir_canon {
        return Err("拒绝删除托管目录以外的文件".into());
    }
    fs::remove_file(&target_canon)
        .map_err(|e| format!("删除托管程序失败（可能正在运行）：{e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn custom_tool_import_binary(
    app: tauri::AppHandle,
    source_path: String,
    conflict: Option<String>,
    target_name: Option<String>,
) -> Result<CustomBinaryImportResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(source_path.trim());
        if !src.is_absolute() {
            return Err("请选择本地绝对路径的可执行程序".into());
        }
        let src_meta = fs::symlink_metadata(&src)
            .map_err(|_| "所选文件不存在或无法访问".to_string())?;
        if !src_meta.is_file() || link(&src_meta) {
            return Err("仅支持导入普通可执行文件".into());
        }
        let src_name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "无法识别所选文件名".to_string())?;
        let raw_desired = target_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(src_name);
        let file_name = validate_file_name(raw_desired)?;

        let dir = tools_dir(&app)?;
        fs::create_dir_all(&dir).map_err(err)?;
        let dest = dir.join(&file_name);

        let mode = conflict.as_deref().unwrap_or("ask").trim().to_lowercase();
        let exists = dest.try_exists().map_err(err)?;
        if exists && mode != "overwrite" {
            return Ok(CustomBinaryImportResult {
                status: "conflict".into(),
                path: dest.to_string_lossy().to_string(),
                file_name: file_name.clone(),
                size_bytes: src_meta.len(),
                suggested_name: suggest_unique_name(&dir, &file_name),
            });
        }
        if exists {
            if let (Ok(sc), Ok(dc)) = (fs::canonicalize(&src), fs::canonicalize(&dest)) {
                if sc == dc {
                    return Ok(CustomBinaryImportResult {
                        status: "imported".into(),
                        path: dest.to_string_lossy().to_string(),
                        file_name,
                        size_bytes: src_meta.len(),
                        suggested_name: String::new(),
                    });
                }
            }
        }
        fs::copy(&src, &dest).map_err(|e| {
            if exists {
                format!("覆盖失败（程序可能正在运行，请先停止或改选重命名）：{e}")
            } else {
                format!("导入可执行程序失败：{e}")
            }
        })?;
        let dest_meta = fs::metadata(&dest).map_err(err)?;
        Ok(CustomBinaryImportResult {
            status: "imported".into(),
            path: dest.to_string_lossy().to_string(),
            file_name,
            size_bytes: dest_meta.len(),
            suggested_name: String::new(),
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn custom_tool_delete_binary(
    app: tauri::AppHandle,
    target_path: String,
) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || delete_managed_binary(&app, &target_path))
        .await
        .map_err(err)?
}

#[allow(dead_code)]
fn _touch_load_for_future_use() {
    let _ = load;
}
