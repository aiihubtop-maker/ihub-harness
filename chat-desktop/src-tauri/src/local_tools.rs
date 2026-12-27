use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tauri::Manager;
pub mod browser;
mod commands;
pub mod custom_tools;
mod environment;
mod files;
pub mod mcp;
mod mutations;
mod patch;
mod paths;
mod registry;
mod search;

static MANAGED_STDIO_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static MANAGED_TOOLS_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

pub fn set_app_handle(app: tauri::AppHandle) {
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = MANAGED_STDIO_DIR.set(dir.join("stdio"));
        let _ = MANAGED_TOOLS_DIR.set(dir.join("tools"));
    }
    browser::set_app_handle(app);
}

fn path_in_dir(path: &Path, dir: &Path) -> bool {
    if path.starts_with(dir) {
        return true;
    }
    #[cfg(windows)]
    {
        let dir_s = dir.to_string_lossy().to_lowercase();
        let path_s = path.to_string_lossy().to_lowercase();
        if path_s == dir_s || path_s.starts_with(&format!("{dir_s}\\")) || path_s.starts_with(&format!("{dir_s}/")) {
            return true;
        }
    }
    false
}

fn is_managed_stdio_path(path: &Path) -> bool {
    if let Some(dir) = MANAGED_STDIO_DIR.get() {
        if path_in_dir(path, dir) {
            return true;
        }
    }
    if let Some(dir) = MANAGED_TOOLS_DIR.get() {
        if path_in_dir(path, dir) {
            return true;
        }
    }
    false
}

pub fn cleanup() {
    browser::cleanup();
    commands::cleanup();
    mcp::cleanup();
}

#[cfg(test)]
mod commands_tests;

#[cfg(test)]
mod files_tests;

type Result<T> = std::result::Result<T, String>;
static SETTINGS: Mutex<()> = Mutex::new(());

/// 本次应用运行期间的活动权限模式，不持久化；新进程固定从写入审批开始。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccessMode {
    WriteApproval,
    AutoReview,
    FullAccess,
}

impl AccessMode {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "write_approval" => Ok(Self::WriteApproval),
            "auto_review" => Ok(Self::AutoReview),
            "full_access" => Ok(Self::FullAccess),
            _ => Err(format!("未知的权限模式：{value}")),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::WriteApproval => "write_approval",
            Self::AutoReview => "auto_review",
            Self::FullAccess => "full_access",
        }
    }
}

static ACTIVE_MODE: LazyLock<Mutex<AccessMode>> =
    LazyLock::new(|| Mutex::new(AccessMode::WriteApproval));

fn current_mode() -> Result<AccessMode> {
    ACTIVE_MODE.lock().map(|mode| *mode).map_err(err)
}

/// 启动时显式初始化进程内活动模式；新进程固定为写入审批。
pub fn init() {
    let _ = current_mode();
}

fn set_mode(mode: AccessMode) -> Result<()> {
    *ACTIVE_MODE.lock().map_err(err)? = mode;
    Ok(())
}

fn validate_mode_switch(mode: AccessMode, permitted: bool) -> Result<()> {
    if mode == AccessMode::FullAccess && !permitted {
        return Err("尚未开启本机完全访问许可，不能进入完全访问模式".into());
    }
    Ok(())
}

fn switch_mode(mode: AccessMode, permitted: bool) -> Result<()> {
    validate_mode_switch(mode, permitted)?;
    set_mode(mode)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AccessState {
    active_mode: AccessMode,
    full_access: bool,
    default_workspace: String,
    default_workspace_error: String,
}

fn normalize(path: &Path) -> String {
    path.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_owned()
}

fn is_unc(path: &Path) -> bool {
    let text = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    text.starts_with(r"\\?\unc\") || (!text.starts_with(r"\\?\") && text.starts_with(r"\\"))
}

fn resolve_home(candidate: &Path, install: Option<&Path>) -> Result<String> {
    if candidate.as_os_str().is_empty() {
        return Err("默认工作目录为空".into());
    }
    let display = candidate.display();
    if is_unc(candidate) {
        return Err(format!("默认工作目录不能是网络或 UNC 路径：{display}"));
    }
    if !candidate.is_dir() {
        return Err(format!("默认工作目录不存在或不是目录：{display}"));
    }
    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("无法解析默认工作目录 {display}：{e}"))?;
    if is_unc(&canonical) {
        return Err(format!("默认工作目录不能是网络或 UNC 路径：{display}"));
    }
    if canonical.parent().is_none() || canonical.file_name().is_none() {
        return Err(format!("默认工作目录不能是盘符根目录：{display}"));
    }
    if let Some(install) = install {
        let install = install
            .canonicalize()
            .unwrap_or_else(|_| install.to_path_buf());
        if canonical == install || canonical.starts_with(&install) {
            return Err(format!("默认工作目录不能是应用安装目录：{display}"));
        }
    }
    Ok(normalize(&canonical))
}

#[cfg(windows)]
fn home_candidate() -> Result<PathBuf> {
    if let Some(profile) = env::var_os("USERPROFILE") {
        if !profile.is_empty() {
            return Ok(PathBuf::from(profile));
        }
    }
    let drive = env::var_os("HOMEDRIVE");
    let path = env::var_os("HOMEPATH");
    match (drive, path) {
        (Some(drive), Some(path)) if !drive.is_empty() && !path.is_empty() => {
            let mut candidate = drive;
            candidate.push(path);
            Ok(PathBuf::from(candidate))
        }
        _ => Err("未设置 USERPROFILE 或 HOMEDRIVE/HOMEPATH，无法确定当前用户主目录".into()),
    }
}

#[cfg(not(windows))]
fn home_candidate() -> Result<PathBuf> {
    Err("当前版本仅支持 Windows 默认工作目录".into())
}

fn default_workspace() -> Result<String> {
    let candidate = home_candidate()?;
    let install = env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    resolve_home(&candidate, install.as_deref())
}

fn access_state(s: &Settings, mode: AccessMode) -> AccessState {
    let (workspace, error) = match default_workspace() {
        Ok(path) => (path, String::new()),
        Err(reason) => (String::new(), reason),
    };
    AccessState {
        active_mode: mode,
        full_access: s.full_access,
        default_workspace: workspace,
        default_workspace_error: error,
    }
}

/// 读取许可与活动模式的原子快照，避免模式切换与撤权并发交错。
fn snapshot(app: &tauri::AppHandle) -> Result<(Settings, AccessMode)> {
    let _guard = SETTINGS.lock().map_err(err)?;
    let settings = load(app)?;
    let mode = current_mode()?;
    Ok((settings, mode))
}

#[derive(Serialize, Deserialize, Default)]
pub struct Settings {
    roots: Vec<String>,
    tools: Vec<String>,
    full_access: bool,
}
#[derive(Deserialize)]
pub struct Call {
    name: String,
    arguments: Value,
    mode: String,
    workspace: String,
    // 以下字段均为 v2 可选字段；缺省时保持 v1 原有行为。
    #[serde(default)]
    revision: Option<String>,
    #[serde(default)]
    tool_call_id: Option<String>,
    // 协议要求接收回执标识；文件变更工具用它作为 operation_id 做幂等与结果未知判定。
    #[serde(default)]
    event_id: Option<String>,
    #[serde(default)]
    manifest_digest: Option<String>,
    #[serde(default)]
    risk: Option<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn config(app: &tauri::AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(err)?
        .join("desktop-tools.json"))
}
fn load(app: &tauri::AppHandle) -> Result<Settings> {
    let file = config(app)?;
    let settings = if file.try_exists().map_err(err)? {
        serde_json::from_slice(&fs::read(file).map_err(err)?).map_err(err)?
    } else {
        Settings::default()
    };
    sync_command_capabilities(&settings);
    Ok(settings)
}

/// 解释器与输出查询能力跟随本机工具开关：关闭某个解释器后通用入口不能再选择它，
/// 关闭输出查询后拒绝启动外部命令。
fn sync_command_capabilities(s: &Settings) {
    let enabled = |name: &str| s.tools.iter().any(|tool| tool == name);
    commands::configure_shells(enabled("execute_powershell"), enabled("execute_cmd"));
    commands::configure_output_query(enabled("get_command_output"));
}
fn save(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("缺少父目录")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(err)?;
    temp.write_all(data).map_err(err)?;
    temp.as_file().sync_all().map_err(err)?;
    temp.persist(path).map_err(err)?;
    Ok(())
}

#[cfg(windows)]
fn choose_path(pick_folder: bool) -> Result<String> {
    use windows::Win32::{System::Com::*, UI::Shell::*};
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(err)?;
        let result = (|| -> windows::core::Result<String> {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            let opts = if pick_folder {
                FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST
            } else {
                FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST
            };
            dialog.SetOptions(opts)?;
            dialog.Show(None)?;
            let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = name.to_string();
            CoTaskMemFree(Some(name.as_ptr().cast()));
            Ok(path?)
        })();
        CoUninitialize();
        result.map_err(err)
    }
}
#[cfg(windows)]
fn choose() -> Result<String> {
    choose_path(true)
}
#[cfg(windows)]
fn confirm(text: &str) -> bool {
    use windows::{
        core::{w, HSTRING},
        Win32::UI::WindowsAndMessaging::*,
    };
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(text),
            w!("Desktop 本地工具"),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        ) == IDYES
    }
}
#[cfg(not(windows))]
fn choose_path(_pick_folder: bool) -> Result<String> {
    Err("当前版本仅支持 Windows 文件/目录选择".into())
}
#[cfg(not(windows))]
fn choose() -> Result<String> {
    choose_path(true)
}

/// 打开系统原生文件或文件夹选择对话框；用户取消时返回 `Ok(None)`。
#[tauri::command]
pub fn local_pick_path(folder: bool) -> Result<Option<String>> {
    match choose_path(folder) {
        Ok(path) => {
            let trimmed = path.trim().to_string();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed))
            }
        }
        Err(_) => Ok(None),
    }
}
#[cfg(not(windows))]
fn confirm(_: &str) -> bool {
    false
}

#[tauri::command]
pub async fn local_settings(
    app: tauri::AppHandle,
    action: String,
    value: String,
    enabled: bool,
) -> Result<Settings> {
    tauri::async_runtime::spawn_blocking(move || update(&app, action, value, enabled))
        .await
        .map_err(err)?
}

#[tauri::command]
pub fn local_registry(app: tauri::AppHandle) -> Result<Vec<registry::ToolEntry>> {
    let mut list: Vec<registry::ToolEntry> = registry::tools()
        .into_iter()
        .map(registry::ToolEntry::from)
        .collect();
    list.extend(mcp::registry_entries(&app)?);
    list.extend(custom_tools::registry_entries(&app)?);
    Ok(list)
}

#[tauri::command]
pub fn local_access_state(app: tauri::AppHandle) -> Result<AccessState> {
    let (settings, mode) = snapshot(&app)?;
    Ok(access_state(&settings, mode))
}

#[tauri::command]
pub fn local_access_mode(app: tauri::AppHandle, mode: String) -> Result<AccessState> {
    let desired = AccessMode::parse(&mode)?;
    let (settings, _) = {
        let _guard = SETTINGS.lock().map_err(err)?;
        let settings = load(&app)?;
        // 切换与撤权都在 SETTINGS 锁内完成，保证许可为假时不会写入完全访问。
        switch_mode(desired, settings.full_access)?;
        (settings, desired)
    };
    Ok(access_state(&settings, desired))
}
fn update(
    app: &tauri::AppHandle,
    action: String,
    value: String,
    enabled: bool,
) -> Result<Settings> {
    let _guard = SETTINGS.lock().map_err(err)?;
    let mut s = load(app)?;
    match action.as_str() {
        "get" => return Ok(s),
        "add" => {
            let selected = choose()?;
            let dir = Path::new(&selected);
            if !dir.is_dir() || selected.starts_with(r"\\") {
                return Err("仅支持本机目录".into());
            }
            let canonical = dir.canonicalize().map_err(err)?;
            let p = canonical
                .to_string_lossy()
                .trim_start_matches(r"\\?\")
                .to_owned();
            if !s.roots.contains(&p) {
                s.roots.push(p)
            }
        }
        "remove" => s.roots.retain(|x| x != &value),
        // 授权确认由设置面板的应用内对话框完成；旧策略的写入、命令与敏感路径仍由 run() 弹原生确认，新策略按 DM 授权裁决执行
        "full" => {
            s.full_access = enabled;
            // 撤销许可同时退出完全访问，避免已开启的活动模式继续放行。
            if !enabled {
                set_mode(AccessMode::WriteApproval)?;
            }
        }
        "toggle" => {
            if registry::find(&value).is_none()
                && mcp::find_tool(app, &value)?.is_none()
                && custom_tools::find_tool(app, &value)?.is_none()
            {
                return Err("未知设置".into());
            }
            s.tools.retain(|x| x != &value);
            if enabled {
                s.tools.push(value)
            }
        }
        _ => return Err("未知设置".into()),
    }
    let file = config(app)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
    save(&file, &serde_json::to_vec(&s).map_err(err)?)?;
    sync_command_capabilities(&s);
    Ok(s)
}

fn sensitive(path: &Path) -> bool {
    if is_managed_stdio_path(path) {
        return true;
    }
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy().to_lowercase();
        name.starts_with(".env")
            || matches!(
                name.as_str(),
                ".git"
                    | ".ssh"
                    | ".aws"
                    | ".gnupg"
                    | ".npmrc"
                    | ".netrc"
                    | "id_rsa"
                    | "id_ed25519"
                    | "desktop-tools.json"
                    | "mcp-servers.json"
                    | "custom-tools.json"
            )
            || name.ends_with(".pem")
            || name.ends_with(".key")
            || name.ends_with(".pfx")
    })
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod mutations_tests;

fn field<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key]
        .as_str()
        .ok_or_else(|| format!("缺少字符串参数 {key}"))
}

fn link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}
fn resolve(root: &Path, raw: &str, full: bool, create: bool) -> Result<PathBuf> {
    let path = Path::new(raw);
    if raw.is_empty()
        || raw.starts_with(r"\\")
        || raw.starts_with("//")
        || (!full && path.is_absolute())
    {
        return Err("需要工作区相对路径".into());
    }
    let mut dest = if path.is_absolute() {
        PathBuf::new()
    } else {
        root.to_owned()
    };
    for part in path.components() {
        match part {
            Component::Normal(v) => {
                let text = v.to_string_lossy();
                if text.contains(':') || text.ends_with([' ', '.']) {
                    return Err("非法路径".into());
                }
                dest.push(v);
                match fs::symlink_metadata(&dest) {
                    Ok(m) if link(&m) => return Err("禁止链接和重解析点".into()),
                    Ok(_) => {}
                    Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(err(e)),
                }
            }
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir if full && path.is_absolute() => {
                dest.push(part)
            }
            _ => return Err("禁止路径穿越".into()),
        }
    }
    let real = if create && !dest.try_exists().map_err(err)? {
        dest.parent()
            .ok_or("无父目录")?
            .canonicalize()
            .map_err(err)?
            .join(dest.file_name().ok_or("缺少文件名")?)
    } else {
        dest.canonicalize().map_err(err)?
    };
    if !full && !real.starts_with(root) {
        return Err("超出允许目录".into());
    }
    Ok(real)
}
fn read(path: &Path, limit: usize) -> Result<String> {
    if !path.is_file() {
        return Err("需要普通文件".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(err)?
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() > limit {
        return Err(format!("文件超过 {limit} 字节"));
    }
    String::from_utf8(bytes).map_err(err)
}
fn run_with<F>(
    s: &Settings,
    call: Call,
    active_mode: AccessMode,
    resolve_default: F,
    confirm: fn(&str) -> bool,
) -> Result<Value>
where
    F: FnOnce() -> Result<String>,
{
    let tool = registry::find(&call.name).ok_or("不支持的工具")?;
    let requested = AccessMode::parse(&call.mode)?;
    if requested != active_mode {
        return Err("调用权限模式与本机当前活动模式不一致".into());
    }
    let full = requested == AccessMode::FullAccess;
    let mode_supported = tool.supported_modes.contains(&requested.as_str());
    if !s.tools.contains(&call.name) || !mode_supported {
        return Err("本机未授权该工具、工作区或权限模式".into());
    }
    if full {
        if !s.full_access {
            return Err("本机未开启完全访问许可".into());
        }
        if call.workspace.is_empty() {
            return Err("完全访问缺少有效工作目录".into());
        }
        let default_root = resolve_default().map_err(|e| format!("默认工作目录不可用：{e}"))?;
        let claimed = Path::new(&call.workspace)
            .canonicalize()
            .map_err(|e| format!("完全访问工作目录不可用：{e}"))?;
        if normalize(&claimed) != default_root {
            return Err("完全访问工作目录与本机默认工作目录不一致".into());
        }
    } else if !s.roots.contains(&call.workspace) {
        return Err("本机未授权该工具、工作区或权限模式".into());
    }
    let v2 = call.tool_call_id.is_some() || call.manifest_digest.is_some();
    if let Some(declared) = call.risk.as_deref() {
        if registry::Risk::parse(declared)? < tool.risk {
            return Err("声明风险低于本机注册风险，拒绝执行".into());
        }
    } else if v2 && tool.risk != registry::Risk::Read {
        return Err("缺少工具风险声明".into());
    }
    match call.revision.as_deref() {
        Some(revision) if revision != tool.revision => {
            return Err(format!(
                "工具版本不一致：调用 revision={revision}，注册表 revision={}",
                tool.revision
            ));
        }
        None if v2 => return Err("v2 调用缺少工具版本 revision".into()),
        _ => {}
    }
    // v2 调用的审批判定由桌面端与 DM 完成：完全访问与自动审批下原生层不再弹确认框，
    // 写入审批保留原生确认，作为应用内批准之外的第二道确认；v1 调用保持原有弹窗行为。
    let auto_mode = v2 && matches!(requested, AccessMode::FullAccess | AccessMode::AutoReview);
    let root = Path::new(&call.workspace).canonicalize().map_err(err)?;
    #[cfg(windows)]
    if normalize(&root) != call.workspace {
        return Err("工作区位置已变化，请重新选择".into());
    }
    let a = &call.arguments;
    // 单路径工具统一走 paths 守卫：敏感路径、系统保护路径与越界在任何模式下都直接拒绝，
    // 不再弹敏感路径确认框；多路径与补丁工具在各自模块内逐项执行同样的守卫。
    let path = match tool.path_rule {
        registry::PathRule::None => None,
        registry::PathRule::Existing => Some(paths::resolve(&root, field(a, "path")?, full, false)?),
        registry::PathRule::Create => Some(paths::resolve(&root, field(a, "path")?, full, true)?),
    };
    if let Some(p) = path.as_deref() {
        paths::check_target(&root, p, full)?;
    }
    // 在用户确认前固定写入前的文件内容，执行时再次核对。
    let before = match path.as_deref() {
        Some(p) if tool.risk == registry::Risk::Write && p.try_exists().map_err(err)? => {
            Some(read(p, 65536)?)
        }
        _ => None,
    };
    if tool.risk != registry::Risk::Read && !auto_mode {
        let preview = a.to_string();
        let summary: String = preview.chars().take(4096).collect();
        let suffix = if summary.len() < preview.len() {
            "…（参数已截断，请核对完整卡片）"
        } else {
            ""
        };
        if !confirm(&format!(
            "确认以当前用户权限执行 {}？\n工作区 {}\n模式 {}\n{}{}",
            tool.name,
            root.display(),
            call.mode,
            summary,
            suffix
        )) {
            return Err("用户拒绝执行工具".into());
        }
    }
    let ctx = registry::Context {
        root: &root,
        path: path.as_deref(),
        call: &call,
        full,
        before,
    };
    (tool.execute)(&ctx)
}

fn run(s: &Settings, call: Call, confirm: fn(&str) -> bool) -> Result<Value> {
    let active = current_mode()?;
    run_with(s, call, active, default_workspace, confirm)
}

/// 原生层失败回执：写操作结果无法确认时带 `unknown=true`，桌面端据此回传
/// `{"ok":false,"unknown":true,"error":…}`，DM 不自动重试。
#[derive(Serialize)]
pub struct NativeFailure {
    error: String,
    unknown: bool,
}

fn native_failure(message: String) -> NativeFailure {
    match message.strip_prefix(mutations::UNKNOWN_PREFIX) {
        Some(reason) => NativeFailure {
            error: reason.trim_start().to_owned(),
            unknown: true,
        },
        None => NativeFailure {
            error: message,
            unknown: false,
        },
    }
}

pub(super) fn remove_tool_switches_with_prefix(app: &tauri::AppHandle, prefix: &str) -> Result<()> {
    let _guard = SETTINGS.lock().map_err(err)?;
    let mut s = load(app)?;
    let before = s.tools.len();
    s.tools.retain(|name| !name.starts_with(prefix));
    if s.tools.len() != before {
        let file = config(app)?;
        fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
        save(&file, &serde_json::to_vec(&s).map_err(err)?)?;
        sync_command_capabilities(&s);
    }
    Ok(())
}

fn run_mcp_with<F>(
    s: &Settings,
    call: Call,
    resolved: &mcp::ResolvedMcpTool,
    active_mode: AccessMode,
    resolve_default: F,
    confirm: fn(&str) -> bool,
) -> Result<Value>
where
    F: FnOnce() -> Result<String>,
{
    let requested = AccessMode::parse(&call.mode)?;
    if requested != active_mode {
        return Err("调用权限模式与本机当前活动模式不一致".into());
    }
    let full = requested == AccessMode::FullAccess;
    if !s.tools.contains(&call.name) {
        return Err("本机未授权该工具、工作区或权限模式".into());
    }
    if full {
        if !s.full_access {
            return Err("本机未开启完全访问许可".into());
        }
        if call.workspace.is_empty() {
            return Err("完全访问缺少有效工作目录".into());
        }
        let default_root = resolve_default().map_err(|e| format!("默认工作目录不可用：{e}"))?;
        let claimed = Path::new(&call.workspace)
            .canonicalize()
            .map_err(|e| format!("完全访问工作目录不可用：{e}"))?;
        if normalize(&claimed) != default_root {
            return Err("完全访问工作目录与本机默认工作目录不一致".into());
        }
    } else if !s.roots.contains(&call.workspace) {
        return Err("本机未授权该工具、工作区或权限模式".into());
    }

    let v2 = call.tool_call_id.is_some() || call.manifest_digest.is_some();
    let registered_risk = resolved.tool.risk;
    if let Some(declared) = call.risk.as_deref() {
        if registry::Risk::parse(declared)? < registered_risk {
            return Err("声明风险低于本机注册风险，拒绝执行".into());
        }
    } else if v2 && registered_risk != registry::Risk::Read {
        return Err("缺少工具风险声明".into());
    }
    match call.revision.as_deref() {
        Some(revision) if revision != resolved.tool.revision => {
            return Err(format!(
                "工具版本不一致：调用 revision={revision}，注册表 revision={}",
                resolved.tool.revision
            ));
        }
        None if v2 => return Err("v2 调用缺少工具版本 revision".into()),
        _ => {}
    }

    let auto_mode = v2 && matches!(requested, AccessMode::FullAccess | AccessMode::AutoReview);
    let root = Path::new(&call.workspace).canonicalize().map_err(err)?;
    #[cfg(windows)]
    if normalize(&root) != call.workspace {
        return Err("工作区位置已变化，请重新选择".into());
    }

    if registered_risk != registry::Risk::Read && !auto_mode {
        let preview = call.arguments.to_string();
        let summary: String = preview.chars().take(4096).collect();
        let suffix = if summary.len() < preview.len() {
            "…（参数已截断，请核对完整卡片）"
        } else {
            ""
        };
        if !confirm(&format!(
            "确认调用 MCP 工具 {}（服务：{}）？\n模式 {}\n{}{}",
            resolved.tool.raw_name, resolved.server.name, call.mode, summary, suffix
        )) {
            return Err("用户拒绝执行工具".into());
        }
    }

    let op_id = call
        .event_id
        .as_deref()
        .or(call.tool_call_id.as_deref());
    mcp::execute_tool(resolved, &call.arguments, op_id)
}

#[tauri::command]
pub async fn local_execute(
    app: tauri::AppHandle,
    call: Call,
) -> std::result::Result<Value, NativeFailure> {
    let outcome = tauri::async_runtime::spawn_blocking(move || -> Result<Value> {
        let s = load(&app)?;
        let result = if registry::find(&call.name).is_some() {
            run(&s, call, confirm)?
        } else if let Some(resolved) = mcp::find_tool(&app, &call.name)? {
            let active = current_mode()?;
            run_mcp_with(&s, call, &resolved, active, default_workspace, confirm)?
        } else if let Some(tool) = custom_tools::find_tool(&app, &call.name)? {
            if !s.tools.iter().any(|t| t == &call.name) {
                return Err(format!("自定义工具未开启：{name}", name = call.name));
            }
            let base = if !call.workspace.trim().is_empty() {
                PathBuf::from(call.workspace.trim())
            } else if let Some(first) = s.roots.first() {
                PathBuf::from(first)
            } else {
                PathBuf::from(default_workspace().unwrap_or_else(|_| ".".to_string()))
            };
            custom_tools::execute_tool(&tool, &call, &base)?
        } else {
            return Err("不支持的工具".into());
        };
        if serde_json::to_vec(&result).map_err(err)?.len() > 105000 {
            return Err("结果过大，请缩小范围".into());
        }
        Ok(result)
    })
    .await
    .map_err(err)
    .map_err(native_failure)?;
    outcome.map_err(native_failure)
}
