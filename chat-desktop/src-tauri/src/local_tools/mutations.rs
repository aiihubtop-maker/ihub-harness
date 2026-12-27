//! 第二期“文件变更”工具：write_file / edit_file / create_directory / move_file / delete_file。
//!
//! 所有执行函数都自行重新解析并校验路径（不依赖 `Context.path`），以便同时支持
//! 单路径与多路径工具，并复用 `local_tools.rs` 既有的 `resolve` / `sensitive` / `link` / `save`。

use super::*;
use super::registry::Context;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashSet,
    fs::OpenOptions,
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
const APP_IDENTIFIER: &str = "top.ihub.agents.desktop";
const MAX_FILE_BYTES: usize = 65_536;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_DIFF_BYTES: usize = 16_000;
const PREVIEW_TREE_LIMIT: usize = 5_000;
const HARD_TREE_LIMIT: usize = 200_000;

pub(crate) const MAX_EVENT_BYTES: usize = 65_536;
pub(crate) const MAX_DATA_BYTES: usize = 105_000;
pub(crate) const UNKNOWN_PREFIX: &str = "unknown=true:";

// ---------------------------------------------------------------------------
// 参数与通用校验
// ---------------------------------------------------------------------------

fn ensure_object(args: &Value, allowed: &[&str]) -> Result<()> {
    let obj = args.as_object().ok_or("参数必须是 JSON 对象")?;
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("未知参数：{key}"));
        }
    }
    Ok(())
}

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    match args.get(key) {
        Some(Value::String(text)) => Ok(text),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
        None => Err(format!("缺少字符串参数 {key}")),
    }
}

fn opt_bool(args: &Value, key: &str, default: bool) -> Result<bool> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("参数 {key} 必须是布尔值")),
    }
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn opt_enum<'a>(args: &'a Value, key: &str, allowed: &[&str], default: &'a str) -> Result<&'a str> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::String(text)) if allowed.contains(&text.as_str()) => Ok(text),
        Some(Value::String(text)) => Err(format!("参数 {key} 不支持取值：{text}")),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn opt_positive_integer(args: &Value, key: &str, default: usize) -> Result<usize> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::Number(number)) => {
            let value = number
                .as_u64()
                .ok_or_else(|| format!("参数 {key} 必须为正整数"))?;
            if value == 0 || value > usize::MAX as u64 {
                return Err(format!("参数 {key} 必须为正整数"));
            }
            Ok(value as usize)
        }
        Some(_) => Err(format!("参数 {key} 必须为正整数")),
    }
}

pub(crate) fn check_event_size(args: &Value) -> Result<()> {
    let size = serde_json::to_vec(args).map_err(err)?.len();
    if size > MAX_EVENT_BYTES {
        return Err(format!(
            "事件体积 {size} 字节超过 {MAX_EVENT_BYTES} 字节上限，请拆分为更小的修改后重试"
        ));
    }
    Ok(())
}

pub(crate) fn ensure_data_size(value: Value) -> Result<Value> {
    let size = serde_json::to_vec(&value).map_err(err)?.len();
    if size > MAX_DATA_BYTES {
        return Err(format!(
            "结果体积 {size} 字节超过 {MAX_DATA_BYTES} 字节上限，请缩小范围或拆分操作"
        ));
    }
    Ok(value)
}

pub(crate) fn unknown_error(reason: impl std::fmt::Display) -> String {
    format!("{UNKNOWN_PREFIX} {reason}")
}

// ---------------------------------------------------------------------------
// 路径与保护规则
// ---------------------------------------------------------------------------

fn normalize_display(path: &Path) -> String {
    normalize(path)
}

fn check_sensitive(path: &Path) -> Result<()> {
    if sensitive(path) {
        return Err("拒绝访问敏感路径".into());
    }
    Ok(())
}

fn link_error() -> String {
    "禁止链接和重解析点".into()
}

fn is_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

fn validate_normal_component(name: &str) -> Result<()> {
    if name.is_empty()
        || name.contains(':')
        || name.contains('\0')
        || name.ends_with(' ')
        || name.ends_with('.')
        || is_reserved_device_name(name)
    {
        return Err("非法路径".into());
    }
    Ok(())
}

pub(crate) fn validate_normal_component_public(name: &str) -> Result<()> {
    validate_normal_component(name)
}

fn norm_key(path: &Path) -> String {
    let text = normalize(path).replace('/', "\\");
    let trimmed = text.trim_end_matches('\\');
    if trimmed.is_empty() {
        text.to_ascii_lowercase()
    } else {
        trimmed.to_ascii_lowercase()
    }
}

fn is_same_or_ancestor(ancestor: &Path, descendant: &Path) -> bool {
    let a = norm_key(ancestor);
    let d = norm_key(descendant);
    if a.is_empty() {
        return false;
    }
    if d == a {
        return true;
    }
    d.strip_prefix(&a)
        .map(|rest| rest.starts_with('\\') || rest.starts_with('/'))
        .unwrap_or(false)
}

fn path_eq_ci(a: &Path, b: &Path) -> bool {
    norm_key(a) == norm_key(b)
}

fn dir_has_exact_name(dir: &Path, name: &std::ffi::OsStr) -> bool {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok())
                .any(|entry| entry.file_name() == name)
        })
        .unwrap_or(false)
}

fn is_drive_root(path: &Path) -> bool {
    path.has_root() && path.parent().is_none()
}

fn drive_prefix(path: &Path) -> Option<String> {
    let text = normalize(path);
    let bytes = text.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        Some((bytes[0] as char).to_ascii_lowercase().to_string())
    } else {
        None
    }
}

fn cross_volume_error() -> String {
    "cross_volume_unsupported：首版仅支持同卷移动，不会自动复制后删除".into()
}

fn check_drive_pair(source: &Path, destination: &Path) -> Result<()> {
    match (drive_prefix(source), drive_prefix(destination)) {
        (Some(a), Some(b)) if a != b => Err(cross_volume_error()),
        _ => Ok(()),
    }
}

fn volume_root(path: &Path) -> Result<String> {
    let text = normalize(path);
    let bytes = text.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        let letter = (bytes[0] as char).to_ascii_uppercase();
        return Ok(format!("{letter}:\\"));
    }
    Err("暂不支持该卷的回收站操作".into())
}

fn protected_bases(root: &Path) -> Vec<(PathBuf, &'static str)> {
    let mut bases: Vec<(PathBuf, &'static str)> = Vec::new();
    bases.push((root.to_owned(), "已授权的工作区根"));
    if let Ok(home) = home_candidate() {
        let home = home.canonicalize().unwrap_or(home);
        bases.push((home, "用户主目录"));
    }
    #[cfg(windows)]
    {
        for var in ["APPDATA", "LOCALAPPDATA"] {
            if let Some(base) = env::var_os(var) {
                if !base.is_empty() {
                    let dir = PathBuf::from(base).join(APP_IDENTIFIER);
                    let dir = dir.canonicalize().unwrap_or(dir);
                    bases.push((dir, "本应用配置或运行目录"));
                }
            }
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            let dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
            bases.push((dir, "本应用配置或运行目录"));
        }
    }
    bases
}

/// 目标是否属于禁止删除/覆盖/移动的受保护路径（目标本身或其祖先命中保护项）。
fn protected_reason(path: &Path, root: &Path) -> Option<&'static str> {
    if is_drive_root(path) {
        return Some("磁盘根目录");
    }
    let bases = protected_bases(root);
    // 目标本身就是某个受保护目录时优先返回其自身标签（工作区可能位于主目录下）。
    if let Some((_, label)) = bases.iter().find(|(base, _)| path_eq_ci(path, base)) {
        return Some(label);
    }
    for (base, label) in &bases {
        if is_same_or_ancestor(path, base) {
            return Some(label);
        }
    }
    None
}

fn missing_parent(root: &Path, raw: &str, _full: bool) -> bool {
    let p = Path::new(raw);
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    let candidate = if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    };
    candidate
        .parent()
        .map(|parent| !parent.exists())
        .unwrap_or(false)
}

/// 完全访问下仍禁止触碰系统保护路径（磁盘根目录、系统目录及其子路径）。
fn guard_system_path(path: PathBuf) -> Result<PathBuf> {
    if super::paths::system_protected(&path) {
        let reason = if is_drive_root(&path) {
            "磁盘根目录"
        } else {
            "系统目录"
        };
        return Err(format!("拒绝访问系统保护路径（{reason}）").into());
    }
    Ok(path)
}

pub(crate) fn resolve_create(root: &Path, raw: &str, full: bool) -> Result<PathBuf> {
    if raw.is_empty() {
        return Err("路径不能为空".into());
    }
    match resolve(root, raw, full, true) {
        Ok(path) => guard_system_path(path),
        Err(error) => {
            if missing_parent(root, raw, full) {
                Err(format!("缺少父目录，请先调用 create_directory 创建父目录：{error}"))
            } else {
                Err(error)
            }
        }
    }
}

pub(crate) fn resolve_existing(root: &Path, raw: &str, full: bool) -> Result<PathBuf> {
    if raw.is_empty() {
        return Err("路径不能为空".into());
    }
    guard_system_path(resolve(root, raw, full, false)?)
}

pub(crate) fn read_bytes_limited(path: &Path) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path).map_err(err)?;
    if link(&meta) {
        return Err(link_error());
    }
    if !meta.is_file() {
        return Err("需要普通文件".into());
    }
    if meta.len() > MAX_READ_BYTES {
        return Err("文件过大，无法处理".into());
    }
    fs::read(path).map_err(err)
}

pub(crate) fn check_regular_file(path: &Path) -> Result<fs::Metadata> {
    let meta = fs::symlink_metadata(path).map_err(err)?;
    if link(&meta) {
        return Err(link_error());
    }
    if !meta.is_file() {
        return Err("需要普通文件".into());
    }
    Ok(meta)
}

// ---------------------------------------------------------------------------
// 文本、版本与差异
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NewlineStyle {
    Lf,
    Crlf,
}

impl NewlineStyle {
    pub(crate) fn detect(text: &str) -> Self {
        let crlf = text.matches("\r\n").count();
        let lf = text.matches('\n').count().saturating_sub(crlf);
        if crlf > lf {
            Self::Crlf
        } else if lf > crlf {
            Self::Lf
        } else if crlf > 0 {
            Self::Crlf
        } else {
            Self::Lf
        }
    }

    fn apply(self, lf_text: &str) -> String {
        match self {
            Self::Lf => lf_text.to_owned(),
            Self::Crlf => lf_text.replace('\n', "\r\n"),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Lf => "lf",
            Self::Crlf => "crlf",
        }
    }
}

pub(crate) fn to_lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

pub(crate) struct TextData {
    pub(crate) bom: bool,
    pub(crate) style: NewlineStyle,
    pub(crate) lf: String,
    pub(crate) trailing_newline: bool,
}

pub(crate) fn decode_text(raw: Vec<u8>) -> Result<TextData> {
    if raw.contains(&0) {
        return Err("拒绝二进制文件".into());
    }
    let bom = raw.starts_with(&[0xEF, 0xBB, 0xBF]);
    let body = if bom { &raw[3..] } else { &raw[..] };
    let text = std::str::from_utf8(body).map_err(|_| "需要 UTF-8 文本文件".to_string())?;
    let style = NewlineStyle::detect(text);
    let trailing_newline = text.ends_with('\n');
    let lf = to_lf(text);
    Ok(TextData {
        bom,
        style,
        lf,
        trailing_newline,
    })
}

pub(crate) fn encode_text(lf_text: &str, style: NewlineStyle, bom: bool) -> Vec<u8> {
    let rendered = style.apply(lf_text);
    let mut bytes = Vec::with_capacity(rendered.len() + if bom { 3 } else { 0 });
    if bom {
        bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    bytes.extend_from_slice(rendered.as_bytes());
    bytes
}

fn fnv_pair(bytes: &[u8]) -> (u64, u64) {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for &byte in bytes {
        h1 ^= byte as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (byte as u64).wrapping_add(0x9e);
        h2 = h2
            .wrapping_mul(0x0000_0100_0000_01b3)
            .rotate_left(5);
    }
    (h1, h2)
}

pub(crate) fn hash_hex(text: &str) -> String {
    let (a, b) = fnv_pair(text.as_bytes());
    format!("{a:016x}{b:016x}")
}

pub(crate) fn content_version(bytes: &[u8]) -> String {
    let (a, b) = fnv_pair(bytes);
    format!("v1:{}:{a:016x}{b:016x}", bytes.len())
}

pub(crate) fn logical_lines(lf: &str) -> Vec<&str> {
    if lf.is_empty() {
        return Vec::new();
    }
    let trimmed = lf.strip_suffix('\n').unwrap_or(lf);
    trimmed.split('\n').collect()
}

struct DiffPreview {
    added: usize,
    removed: usize,
    text: String,
    truncated: bool,
}

fn diff_preview(old_lf: &str, new_lf: &str, label: &str) -> DiffPreview {
    let old = logical_lines(old_lf);
    let new = logical_lines(new_lf);
    let mut prefix = 0;
    while prefix < old.len() && prefix < new.len() && old[prefix] == new[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < old.len().saturating_sub(prefix)
        && suffix < new.len().saturating_sub(prefix)
        && old[old.len() - 1 - suffix] == new[new.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let old_middle_end = old.len() - suffix;
    let new_middle_end = new.len() - suffix;
    let removed = old_middle_end - prefix;
    let added = new_middle_end - prefix;
    let mut text = String::new();
    let mut truncated = false;
    if added > 0 || removed > 0 {
        let old_start = if removed > 0 { prefix + 1 } else { prefix };
        let new_start = if added > 0 { prefix + 1 } else { prefix };
        let header = format!(
            "--- a/{label}\n+++ b/{label}\n@@ -{old_start},{removed} +{new_start},{added} @@\n"
        );
        push_limited(&mut text, &header, &mut truncated);
        if prefix > 0 {
            let context = format!(" {}\n", old[prefix - 1]);
            push_limited(&mut text, &context, &mut truncated);
        }
        for line in &old[prefix..old_middle_end] {
            push_limited(&mut text, &format!("-{line}\n"), &mut truncated);
        }
        for line in &new[prefix..new_middle_end] {
            push_limited(&mut text, &format!("+{line}\n"), &mut truncated);
        }
        if suffix > 0 {
            let context = format!(" {}\n", old[old_middle_end]);
            push_limited(&mut text, &context, &mut truncated);
        }
    }
    DiffPreview {
        added,
        removed,
        text,
        truncated,
    }
}

fn push_limited(target: &mut String, line: &str, truncated: &mut bool) {
    if *truncated {
        return;
    }
    if target.len() + line.len() > MAX_DIFF_BYTES {
        *truncated = true;
        target.push_str("…（差异已截断）\n");
    } else {
        target.push_str(line);
    }
}

fn file_identity(path: &Path, meta: &fs::Metadata) -> String {
    let kind = if meta.is_dir() {
        "dir"
    } else if meta.is_file() {
        "file"
    } else {
        "other"
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        format!(
            "{}|{kind}|{}|{}|{}|{}",
            norm_key(path),
            meta.len(),
            meta.creation_time(),
            meta.last_write_time(),
            meta.file_attributes()
        )
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}|{kind}|{}|{}|{}|{}",
            norm_key(path),
            meta.len(),
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ino()
        )
    }
}

// ---------------------------------------------------------------------------
// 操作日志 / 幂等去重组件
// ---------------------------------------------------------------------------

thread_local! {
    static OP_LOG_DIR: RefCell<Option<PathBuf>> = RefCell::new(None);
}

/// 仅供测试指定操作日志目录，避免测试触碰真实应用数据目录。
#[cfg(test)]
pub(crate) fn with_operation_log<T>(dir: &Path, f: impl FnOnce() -> T) -> T {
    let previous = OP_LOG_DIR.with(|cell| cell.replace(Some(dir.to_path_buf())));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    OP_LOG_DIR.with(|cell| {
        *cell.borrow_mut() = previous;
    });
    match result {
        Ok(value) => value,
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

fn operation_log_dir() -> Result<PathBuf> {
    if let Some(dir) = OP_LOG_DIR.with(|cell| cell.borrow().clone()) {
        return Ok(dir);
    }
    #[cfg(windows)]
    {
        let base = env::var_os("LOCALAPPDATA")
            .or_else(|| env::var_os("APPDATA"))
            .filter(|value| !value.is_empty())
            .ok_or("无法确定本机应用数据目录，不能记录操作日志")?;
        Ok(PathBuf::from(base)
            .join(APP_IDENTIFIER)
            .join("desktop-operation-log"))
    }
    #[cfg(not(windows))]
    {
        let home = env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .ok_or("无法确定本机应用数据目录，不能记录操作日志")?;
        Ok(PathBuf::from(home)
            .join(".local/share")
            .join(APP_IDENTIFIER)
            .join("desktop-operation-log"))
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct OpRecord {
    pub version: u32,
    pub tool: String,
    pub fingerprint: String,
    pub status: String,
    #[serde(default)]
    pub receipt: Option<Value>,
    #[serde(default)]
    pub detail: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
    pub updated_at: u64,
}

struct OpLog {
    dir: PathBuf,
}

impl OpLog {
    fn new() -> Result<Self> {
        Ok(Self {
            dir: operation_log_dir()?,
        })
    }

    fn path(&self, key: &str) -> PathBuf {
        self.dir.join(format!("{}.json", hash_hex(key)))
    }

    fn load(&self, key: &str) -> Result<Option<OpRecord>> {
        match fs::read(self.path(key)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(err),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(err(e)),
        }
    }

    fn store(&self, key: &str, record: &OpRecord) -> Result<()> {
        fs::create_dir_all(&self.dir).map_err(err)?;
        let bytes = serde_json::to_vec(record).map_err(err)?;
        save(&self.path(key), &bytes)
    }

    fn backup_path(&self, key: &str, index: usize) -> PathBuf {
        self.dir
            .join("backups")
            .join(format!("{}.{index}.bak", hash_hex(key)))
    }
}

static IN_FLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn remove_in_flight(key: &str) {
    if let Ok(mut guard) = IN_FLIGHT.lock() {
        guard.remove(key);
    }
}

fn operation_key(call: &Call, tool: &str) -> Option<String> {
    let op_id = call
        .event_id
        .as_deref()
        .filter(|value| !value.is_empty())
        .or_else(|| call.tool_call_id.as_deref().filter(|value| !value.is_empty()))?;
    let workspace = normalize(Path::new(&call.workspace));
    Some(format!("{tool}\0{workspace}\0{op_id}"))
}

fn args_fingerprint(tool: &str, workspace: &str, args: &Value) -> String {
    let args_text = serde_json::to_string(args).unwrap_or_default();
    hash_hex(&format!("{tool}\0{workspace}\0{args_text}"))
}

pub(crate) enum Reservation {
    Replay(Value),
    Active(Option<ActiveOp>),
}

pub(crate) struct ActiveOp {
    key: String,
    fingerprint: String,
    tool: String,
    log: OpLog,
    finished: bool,
}

impl ActiveOp {
    fn base_record(&self, status: &str, receipt: Option<Value>, detail: Option<Value>, error: Option<String>) -> OpRecord {
        OpRecord {
            version: 1,
            tool: self.tool.clone(),
            fingerprint: self.fingerprint.clone(),
            status: status.to_owned(),
            receipt,
            detail,
            error,
            updated_at: now_secs(),
        }
    }

    pub(crate) fn update_detail(&self, detail: Value) -> Result<()> {
        self.log
            .store(&self.key, &self.base_record("pending", None, Some(detail), None))
    }

    pub(crate) fn write_backup(&self, index: usize, data: &[u8]) -> Result<PathBuf> {
        let path = self.log.backup_path(&self.key, index);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(err)?;
        }
        save(&path, data)?;
        Ok(path)
    }

    pub(crate) fn remove_backup(&self, index: usize) {
        let _ = fs::remove_file(self.log.backup_path(&self.key, index));
    }

    pub(crate) fn complete(mut self, receipt: &Value, detail: Option<Value>) -> Result<()> {
        let record = self.base_record("completed", Some(receipt.clone()), detail, None);
        self.log.store(&self.key, &record)?;
        self.finished = true;
        remove_in_flight(&self.key);
        Ok(())
    }

    pub(crate) fn unknown(mut self, error: impl Into<String>, detail: Option<Value>) {
        let record = self.base_record("unknown", None, detail, Some(error.into()));
        let _ = self.log.store(&self.key, &record);
        self.finished = true;
        remove_in_flight(&self.key);
    }

    pub(crate) fn clean(mut self) {
        let _ = fs::remove_file(self.log.path(&self.key));
        self.finished = true;
        remove_in_flight(&self.key);
    }
}

impl Drop for ActiveOp {
    fn drop(&mut self) {
        if !self.finished {
            // 未显式 complete/clean/unknown 时保留 pending 记录，下次同 operation_id 返回 unknown，不会静默重放。
            remove_in_flight(&self.key);
        }
    }
}

pub(crate) fn reserve(call: &Call, tool: &str, args: &Value) -> Result<Reservation> {
    let Some(key) = operation_key(call, tool) else {
        return Ok(Reservation::Active(None));
    };
    let workspace = normalize(Path::new(&call.workspace));
    let fingerprint = args_fingerprint(tool, &workspace, args);
    let mut in_flight = IN_FLIGHT.lock().map_err(err)?;
    if in_flight.contains(&key) {
        return Err(unknown_error("同一操作标识正在执行，不能重复执行"));
    }
    let log = OpLog::new()?;
    if let Some(record) = log.load(&key)? {
        if record.tool != tool || record.fingerprint != fingerprint {
            return Err("同一操作标识已用于不同工具或参数，拒绝执行".into());
        }
        return match record.status.as_str() {
            "completed" => Ok(Reservation::Replay(
                record.receipt.unwrap_or(Value::Null),
            )),
            _ => Err(unknown_error(format!(
                "操作结果未知（状态 {}），不会自动重放；请核对操作日志与磁盘状态",
                record.status
            ))),
        };
    }
    fs::create_dir_all(&log.dir).map_err(err)?;
    let record = OpRecord {
        version: 1,
        tool: tool.to_owned(),
        fingerprint,
        status: "pending".into(),
        receipt: None,
        detail: None,
        error: None,
        updated_at: now_secs(),
    };
    log.store(&key, &record)?;
    in_flight.insert(key.clone());
    Ok(Reservation::Active(Some(ActiveOp {
        key,
        fingerprint: record.fingerprint,
        tool: tool.to_owned(),
        log,
        finished: false,
    })))
}

pub(crate) struct ToolFailure {
    pub(crate) message: String,
    pub(crate) unknown: bool,
    pub(crate) detail: Option<Value>,
}

impl ToolFailure {
    pub(crate) fn clean(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unknown: false,
            detail: None,
        }
    }

    pub(crate) fn unknown(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            unknown: true,
            detail: None,
        }
    }

    pub(crate) fn with_detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }
}

impl From<String> for ToolFailure {
    fn from(message: String) -> Self {
        Self::clean(message)
    }
}

impl From<&str> for ToolFailure {
    fn from(message: &str) -> Self {
        Self::clean(message)
    }
}

pub(crate) type Out<T> = std::result::Result<T, ToolFailure>;

fn finish_ok(handle: Option<ActiveOp>, receipt: Value, detail: Option<Value>) -> Result<Value> {
    let receipt = ensure_data_size(receipt)?;
    if let Some(op) = handle {
        op.complete(&receipt, detail)?;
    }
    Ok(receipt)
}

fn finish_unknown(handle: Option<ActiveOp>, failure: ToolFailure) -> String {
    let message = failure.message;
    if let Some(op) = handle {
        op.unknown(&message, failure.detail);
    }
    unknown_error(message)
}

fn run_with_ops(
    c: &Context,
    tool: &str,
    args: &Value,
    dry_run: bool,
    body: impl FnOnce() -> Out<Value>,
) -> Result<Value> {
    check_event_size(args)?;
    if dry_run {
        return body().map_err(|failure| failure.message);
    }
    let handle = match reserve(c.call, tool, args)? {
        Reservation::Replay(receipt) => return Ok(receipt),
        Reservation::Active(handle) => handle,
    };
    match body() {
        Ok(receipt) => finish_ok(handle, receipt, None),
        Err(failure) if failure.unknown => Err(finish_unknown(handle, failure)),
        Err(failure) => {
            if let Some(op) = handle {
                op.clean();
            }
            Err(failure.message)
        }
    }
}

fn check_approval_baseline(c: &Context, current: Option<&[u8]>) -> Result<()> {
    if c.path.is_none() && c.before.is_none() {
        return Ok(());
    }
    let matches = match (&c.before, current) {
        (Some(expected), Some(actual)) => expected.as_bytes() == actual,
        (None, None) => true,
        _ => false,
    };
    if !matches {
        return Err("文件在审批期间已发生外部修改，请重新读取并确认".into());
    }
    Ok(())
}

fn check_expected_version(expected: Option<&str>, current: Option<&String>) -> Result<()> {
    let Some(expected) = expected else {
        return Ok(());
    };
    if expected.is_empty() {
        return Err("expected_version 不能为空".into());
    }
    match current {
        Some(actual) if actual == expected => Ok(()),
        Some(actual) => Err(format!(
            "文件版本不一致：期望 {expected}，当前 {actual}，请重新读取文件后再修改"
        )),
        None => Err(format!(
            "文件版本不一致：期望 {expected}，但目标文件不存在"
        )),
    }
}

// ---------------------------------------------------------------------------
// 原子写入
// ---------------------------------------------------------------------------

fn is_link_unsupported(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(1) | Some(50))
}

fn atomic_replace(path: &Path, data: &[u8]) -> Result<()> {
    // 复用既有 save：同目录临时文件、fsync 后原子替换；失败不截断原文件。
    save(path, data)
}

fn atomic_create_new(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("缺少父目录")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(err)?;
    temp.write_all(data).map_err(err)?;
    temp.as_file().sync_all().map_err(err)?;
    match fs::hard_link(temp.path(), path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("目标已存在，create_only 不允许覆盖".into())
        }
        Err(e) if is_link_unsupported(&e) => {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .map_err(|e| {
                    if e.kind() == std::io::ErrorKind::AlreadyExists {
                        "目标已存在，create_only 不允许覆盖".to_string()
                    } else {
                        err(e)
                    }
                })?;
            if let Err(write_error) = file.write_all(data).and_then(|_| file.sync_all()) {
                drop(file);
                let _ = fs::remove_file(path);
                return Err(err(write_error));
            }
            Ok(())
        }
        Err(e) => Err(err(e)),
    }
}

fn classify_write_failure(
    target: &Path,
    new_bytes: &[u8],
    old_raw: Option<&[u8]>,
    write_error: String,
) -> ToolFailure {
    let now = fs::read(target).ok();
    if now.as_deref() == Some(new_bytes) {
        // 内容已按目标状态落盘，按成功处理由调用方决定。
        return ToolFailure::unknown(write_error);
    }
    match (now.as_deref(), old_raw) {
        (None, None) => ToolFailure::clean(write_error),
        (Some(current), Some(old)) if current == old => ToolFailure::clean(write_error),
        _ => ToolFailure::unknown(format!("写入失败且目标状态无法确认：{write_error}")),
    }
}

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

fn validate_write_args(args: &Value) -> Result<()> {
    ensure_object(
        args,
        &[
            "path",
            "content",
            "create_only",
            "expected_version",
            "newline",
            "dry_run",
        ],
    )?;
    req_str(args, "path")?;
    req_str(args, "content")?;
    opt_bool(args, "create_only", false)?;
    opt_str(args, "expected_version")?;
    opt_enum(args, "newline", &["preserve", "lf", "crlf"], "preserve")?;
    opt_bool(args, "dry_run", false)?;
    Ok(())
}

fn write_file(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_write_args(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    run_with_ops(c, "write_file", args, dry_run, || write_file_body(c, dry_run))
}

fn write_file_body(c: &Context, dry_run: bool) -> Out<Value> {
    let args = &c.call.arguments;
    let raw_path = req_str(args, "path")?;
    if raw_path.is_empty() {
        return Err(ToolFailure::clean("路径不能为空"));
    }
    let content = req_str(args, "content")?;
    if content.contains('\0') {
        return Err(ToolFailure::clean("内容包含 NUL 字符，拒绝写入二进制数据"));
    }
    let create_only = opt_bool(args, "create_only", false)?;
    let expected_version = opt_str(args, "expected_version")?;
    let newline = opt_enum(args, "newline", &["preserve", "lf", "crlf"], "preserve")?;
    let target = resolve_create(c.root, raw_path, c.full)?;
    check_sensitive(&target)?;
    let current_raw: Option<Vec<u8>> = match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if link(&meta) {
                return Err(ToolFailure::clean(link_error()));
            }
            if meta.is_dir() {
                return Err(ToolFailure::clean("目标是目录，不能写入文本文件"));
            }
            if !meta.is_file() {
                return Err(ToolFailure::clean("目标不是普通文件"));
            }
            if create_only {
                return Err(ToolFailure::clean("目标已存在，create_only 不允许覆盖"));
            }
            Some(read_bytes_limited(&target)?)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(ToolFailure::clean(err(e))),
    };
    check_approval_baseline(c, current_raw.as_deref())?;
    let current_version = current_raw.as_ref().map(|bytes| content_version(bytes));
    check_expected_version(expected_version, current_version.as_ref())?;
    let old = match &current_raw {
        Some(bytes) => Some(decode_text(bytes.clone())?),
        None => None,
    };
    let old_lf = old.as_ref().map(|text| text.lf.as_str()).unwrap_or("");
    let old_style = old.as_ref().map(|text| text.style).unwrap_or(NewlineStyle::Lf);
    let old_bom = old.as_ref().map(|text| text.bom).unwrap_or(false);
    let old_len = current_raw.as_ref().map(|bytes| bytes.len()).unwrap_or(0);
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let new_lf = to_lf(content);
    let style = match newline {
        "lf" => NewlineStyle::Lf,
        "crlf" => NewlineStyle::Crlf,
        _ => {
            if current_raw.is_some() {
                old_style
            } else {
                NewlineStyle::Lf
            }
        }
    };
    let new_bytes = encode_text(&new_lf, style, old_bom);
    if new_bytes.len() > MAX_FILE_BYTES {
        return Err(ToolFailure::clean(format!(
            "最终文本 {} 字节超过 {MAX_FILE_BYTES} 字节上限",
            new_bytes.len()
        )));
    }
    let new_version = content_version(&new_bytes);
    let diff = diff_preview(old_lf, &new_lf, &normalize_display(&target));
    let changed_bytes = new_bytes.len() as i64 - old_len as i64;
    if dry_run {
        let preview = json!({
            "path": normalize_display(&target),
            "dry_run": true,
            "applied": false,
            "created": current_raw.is_none(),
            "create_only": create_only,
            "bytes": new_bytes.len(),
            "previous_bytes": old_len,
            "changed_bytes": changed_bytes,
            "added_lines": diff.added,
            "removed_lines": diff.removed,
            "diff": diff.text,
            "diff_truncated": diff.truncated,
            "previous_version": current_version,
            "version": new_version,
            "newline": style.as_str(),
        });
        return ensure_data_size(preview).map_err(ToolFailure::from);
    }
    // 提交前重验路径与原始版本，防止预检/审批后被替换。
    let verified = resolve_create(c.root, raw_path, c.full)?;
    if verified != target {
        return Err(ToolFailure::clean("目标路径已变化，请重新确认"));
    }
    check_sensitive(&verified)?;
    let current_now: Option<Vec<u8>> = match fs::symlink_metadata(&verified) {
        Ok(meta) => {
            if link(&meta) {
                return Err(ToolFailure::clean(link_error()));
            }
            if !meta.is_file() {
                return Err(ToolFailure::clean("目标不是普通文件"));
            }
            Some(read_bytes_limited(&verified)?)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(ToolFailure::clean(err(e))),
    };
    check_approval_baseline(c, current_now.as_deref())?;
    let current_now_version = current_now.as_ref().map(|bytes| content_version(bytes));
    if current_now_version != current_version {
        return Err(ToolFailure::clean(
            "文件在预检后已被外部修改，请重新读取并确认",
        ));
    }
    if create_only && current_now.is_some() {
        return Err(ToolFailure::clean("目标已存在，create_only 不允许覆盖"));
    }
    let write_result = if current_now.is_none() {
        atomic_create_new(&verified, &new_bytes)
    } else {
        atomic_replace(&verified, &new_bytes)
    };
    if let Err(write_error) = write_result {
        let failure = classify_write_failure(&verified, &new_bytes, current_now.as_deref(), write_error);
        if failure.unknown {
            if fs::read(&verified).ok().as_deref() == Some(new_bytes.as_slice()) {
                // 已落盘，继续返回成功回执。
            } else {
                return Err(failure);
            }
        } else {
            return Err(failure);
        }
    }
    let receipt = json!({
        "path": normalize_display(&verified),
        "applied": true,
        "dry_run": false,
        "created": current_now.is_none(),
        "bytes": new_bytes.len(),
        "previous_bytes": old_len,
        "changed_bytes": changed_bytes,
        "added_lines": diff.added,
        "removed_lines": diff.removed,
        "previous_version": current_version,
        "version": new_version,
    });
    ensure_data_size(receipt).map_err(ToolFailure::from)
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

fn validate_edit_args(args: &Value) -> Result<()> {
    ensure_object(
        args,
        &[
            "path",
            "old_text",
            "new_text",
            "expected_matches",
            "expected_version",
            "dry_run",
        ],
    )?;
    req_str(args, "path")?;
    req_str(args, "old_text")?;
    req_str(args, "new_text")?;
    opt_positive_integer(args, "expected_matches", 1)?;
    opt_str(args, "expected_version")?;
    opt_bool(args, "dry_run", false)?;
    Ok(())
}

fn edit_file(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_edit_args(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    run_with_ops(c, "edit_file", args, dry_run, || edit_file_body(c, dry_run))
}

fn edit_file_body(c: &Context, dry_run: bool) -> Out<Value> {
    let args = &c.call.arguments;
    let raw_path = req_str(args, "path")?;
    if raw_path.is_empty() {
        return Err(ToolFailure::clean("路径不能为空"));
    }
    let old_text = req_str(args, "old_text")?;
    if old_text.is_empty() {
        return Err(ToolFailure::clean("old_text 不能为空"));
    }
    let new_text = req_str(args, "new_text")?;
    if old_text.contains('\0') || new_text.contains('\0') {
        return Err(ToolFailure::clean("文本包含 NUL 字符，拒绝处理二进制数据"));
    }
    let expected_matches = opt_positive_integer(args, "expected_matches", 1)?;
    let expected_version = opt_str(args, "expected_version")?;
    let target = resolve_existing(c.root, raw_path, c.full)?;
    check_sensitive(&target)?;
    check_regular_file(&target)?;
    let current_raw = read_bytes_limited(&target)?;
    check_approval_baseline(c, Some(&current_raw))?;
    let current_version = content_version(&current_raw);
    check_expected_version(expected_version, Some(&current_version))?;
    let decoded = decode_text(current_raw.clone())?;
    let old_lf = to_lf(old_text);
    let new_lf = to_lf(new_text);
    let matches = decoded.lf.match_indices(&old_lf).count();
    if matches != expected_matches {
        let message = if expected_matches == 1 {
            format!("需要唯一匹配的原文：期望 1，实际 {matches}")
        } else {
            format!("匹配数量不符：期望 {expected_matches}，实际 {matches}")
        };
        return Err(ToolFailure::clean(message));
    }
    let result_lf = decoded.lf.replace(&old_lf, &new_lf);
    let new_bytes = encode_text(&result_lf, decoded.style, decoded.bom);
    if new_bytes.len() > MAX_FILE_BYTES {
        return Err(ToolFailure::clean(format!(
            "最终文本 {} 字节超过 {MAX_FILE_BYTES} 字节上限",
            new_bytes.len()
        )));
    }
    let new_version = content_version(&new_bytes);
    let diff = diff_preview(&decoded.lf, &result_lf, &normalize_display(&target));
    let changed_bytes = new_bytes.len() as i64 - current_raw.len() as i64;
    if dry_run {
        let preview = json!({
            "path": normalize_display(&target),
            "dry_run": true,
            "applied": false,
            "replacements": matches,
            "bytes": new_bytes.len(),
            "previous_bytes": current_raw.len(),
            "changed_bytes": changed_bytes,
            "added_lines": diff.added,
            "removed_lines": diff.removed,
            "diff": diff.text,
            "diff_truncated": diff.truncated,
            "previous_version": current_version,
            "version": new_version,
        });
        return ensure_data_size(preview).map_err(ToolFailure::from);
    }
    let verified = resolve_existing(c.root, raw_path, c.full)?;
    if verified != target {
        return Err(ToolFailure::clean("目标路径已变化，请重新确认"));
    }
    check_sensitive(&verified)?;
    check_regular_file(&verified)?;
    let current_now = read_bytes_limited(&verified)?;
    check_approval_baseline(c, Some(&current_now))?;
    if content_version(&current_now) != current_version {
        return Err(ToolFailure::clean(
            "文件在预检后已被外部修改，请重新读取并确认",
        ));
    }
    let write_result = atomic_replace(&verified, &new_bytes);
    if let Err(write_error) = write_result {
        let failure = classify_write_failure(&verified, &new_bytes, Some(&current_now), write_error);
        if failure.unknown {
            if fs::read(&verified).ok().as_deref() != Some(new_bytes.as_slice()) {
                return Err(failure);
            }
        } else {
            return Err(failure);
        }
    }
    let receipt = json!({
        "path": normalize_display(&verified),
        "applied": true,
        "dry_run": false,
        "replacements": matches,
        "bytes": new_bytes.len(),
        "previous_bytes": current_raw.len(),
        "changed_bytes": changed_bytes,
        "previous_version": current_version,
        "version": new_version,
    });
    ensure_data_size(receipt).map_err(ToolFailure::from)
}

// ---------------------------------------------------------------------------
// create_directory
// ---------------------------------------------------------------------------

struct DirPlan {
    target: PathBuf,
    existing_target: bool,
    pending: Vec<PathBuf>,
}

fn plan_directory(root: &Path, raw: &str, full: bool, parents: bool) -> Result<DirPlan> {
    if raw.is_empty() {
        return Err("路径不能为空".into());
    }
    let raw_path = Path::new(raw);
    match resolve(root, raw, full, true) {
        Ok(target) => {
            check_sensitive(&target)?;
            match fs::symlink_metadata(&target) {
                Ok(meta) => {
                    if link(&meta) {
                        return Err(link_error());
                    }
                    if !meta.is_dir() {
                        return Err("目标已存在且不是目录".into());
                    }
                    let canonical = target.canonicalize().map_err(err)?;
                    Ok(DirPlan {
                        target: canonical,
                        existing_target: true,
                        pending: Vec::new(),
                    })
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let parent = target.parent().ok_or("缺少父目录")?;
                    let parent_meta = fs::symlink_metadata(parent).map_err(err)?;
                    if link(&parent_meta) {
                        return Err(link_error());
                    }
                    if !parent_meta.is_dir() {
                        return Err("父路径不是目录".into());
                    }
                    Ok(DirPlan {
                        target,
                        existing_target: false,
                        pending: vec![],
                    })
                }
                Err(e) => Err(err(e)),
            }
        }
        Err(resolve_error) => {
            if !parents {
                if missing_parent(root, raw, full) {
                    return Err(format!(
                        "缺少父目录（parents=false 不递归创建）：{resolve_error}"
                    ));
                }
                return Err(resolve_error);
            }
            let mut base = if raw_path.is_absolute() {
                if !full {
                    return Err("需要工作区相对路径".into());
                }
                PathBuf::new()
            } else {
                root.to_path_buf()
            };
            let mut pending: Vec<PathBuf> = Vec::new();
            let mut first_missing = false;
            for part in raw_path.components() {
                match part {
                    Component::CurDir => {}
                    Component::Prefix(prefix) => {
                        if !full || !raw_path.is_absolute() {
                            return Err("需要工作区相对路径".into());
                        }
                        base.push(prefix.as_os_str());
                    }
                    Component::RootDir => {
                        if !full || !raw_path.is_absolute() {
                            return Err("需要工作区相对路径".into());
                        }
                        base.push(part.as_os_str());
                    }
                    Component::Normal(value) => {
                        let text = value.to_string_lossy();
                        validate_normal_component(&text)?;
                        base.push(value);
                        let candidate = base.clone();
                        if first_missing {
                            pending.push(candidate);
                            continue;
                        }
                        check_sensitive(&candidate)?;
                        match fs::symlink_metadata(&candidate) {
                            Ok(meta) => {
                                if link(&meta) {
                                    return Err(link_error());
                                }
                                if !meta.is_dir() {
                                    return Err(format!(
                                        "路径分量不是目录：{}",
                                        normalize_display(&candidate)
                                    ));
                                }
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                                first_missing = true;
                                pending.push(candidate);
                            }
                            Err(e) => return Err(err(e)),
                        }
                    }
                    _ => return Err("禁止路径穿越".into()),
                }
            }
            if pending.is_empty() {
                return Err(resolve_error);
            }
            let target = pending.last().cloned().ok_or("缺少目标目录")?;
            Ok(DirPlan {
                target,
                existing_target: false,
                pending,
            })
        }
    }
}

thread_local! {
    static CREATE_FAILPOINT: RefCell<Option<usize>> = RefCell::new(None);
}

#[cfg(test)]
pub(crate) fn with_create_failpoint<T>(at: Option<usize>, f: impl FnOnce() -> T) -> T {
    let previous = CREATE_FAILPOINT.with(|cell| cell.replace(at));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    CREATE_FAILPOINT.with(|cell| {
        *cell.borrow_mut() = previous;
    });
    match result {
        Ok(value) => value,
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

fn maybe_fail_create(index: usize) -> Result<()> {
    let fail_at = CREATE_FAILPOINT.with(|cell| *cell.borrow());
    if fail_at == Some(index) {
        return Err("模拟创建目录失败".into());
    }
    Ok(())
}

fn validate_create_directory_args(args: &Value) -> Result<()> {
    ensure_object(args, &["path", "parents", "exist_ok", "dry_run"])?;
    req_str(args, "path")?;
    opt_bool(args, "parents", false)?;
    opt_bool(args, "exist_ok", true)?;
    opt_bool(args, "dry_run", false)?;
    Ok(())
}

fn create_directory(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_create_directory_args(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    run_with_ops(
        c,
        "create_directory",
        args,
        dry_run,
        || create_directory_body(c, dry_run),
    )
}

fn create_directory_body(c: &Context, dry_run: bool) -> Out<Value> {
    let args = &c.call.arguments;
    let raw = req_str(args, "path")?;
    let parents = opt_bool(args, "parents", false)?;
    let exist_ok = opt_bool(args, "exist_ok", true)?;
    let plan = plan_directory(c.root, raw, c.full, parents)?;
    if plan.existing_target && !exist_ok {
        return Err(ToolFailure::clean("目标目录已存在（exist_ok=false）"));
    }
    let planned_pending = if plan.existing_target {
        Vec::new()
    } else if plan.pending.is_empty() {
        vec![plan.target.clone()]
    } else {
        plan.pending.clone()
    };
    if dry_run {
        let would_create: Vec<String> = planned_pending
            .iter()
            .map(|p| normalize_display(p))
            .collect();
        let preview = json!({
            "path": normalize_display(&plan.target),
            "dry_run": true,
            "applied": false,
            "created": false,
            "created_paths": [],
            "would_create": would_create,
            "already_exists": plan.existing_target,
        });
        return ensure_data_size(preview).map_err(ToolFailure::from);
    }
    // 提交前再次检查逐级路径状态。
    let verified = plan_directory(c.root, raw, c.full, parents)?;
    if verified.target != plan.target
        || verified.existing_target != plan.existing_target
        || verified.pending != plan.pending
    {
        return Err(ToolFailure::clean("目录状态在预检后已变化，请重新确认"));
    }
    if verified.existing_target {
        let receipt = json!({
            "path": normalize_display(&verified.target),
            "dry_run": false,
            "applied": true,
            "created": false,
            "created_paths": [],
            "already_exists": true,
        });
        return ensure_data_size(receipt).map_err(ToolFailure::from);
    }
    let pending = if verified.pending.is_empty() {
        vec![verified.target.clone()]
    } else {
        verified.pending.clone()
    };
    let mut created_paths: Vec<PathBuf> = Vec::new();
    for (index, dir) in pending.iter().enumerate() {
        if let Err(e) = maybe_fail_create(index) {
            let mut detail = json!({
                "created_paths": created_paths.iter().map(|p| normalize_display(p)).collect::<Vec<_>>()
            });
            if created_paths.is_empty() {
                return Err(ToolFailure::clean(format!("创建目录失败：{e}")));
            }
            detail["failed_path"] = json!(normalize_display(dir));
            return Err(ToolFailure::unknown(format!(
                "创建目录部分失败：{e}；已创建目录：{}",
                created_paths
                    .iter()
                    .map(|p| normalize_display(p))
                    .collect::<Vec<_>>()
                    .join("、")
            ))
            .with_detail(detail));
        }
        match fs::create_dir(dir) {
            Ok(()) => created_paths.push(dir.clone()),
            Err(e) => {
                let exists_meta = fs::symlink_metadata(dir).ok();
                let failed_is_link = exists_meta.as_ref().map(link).unwrap_or(false);
                if exists_meta.is_none() && created_paths.is_empty() {
                    return Err(ToolFailure::clean(format!("创建目录失败：{e}")));
                }
                let reason = if failed_is_link {
                    format!("目录被链接或重解析点替换：{e}")
                } else {
                    e.to_string()
                };
                let detail = json!({
                    "created_paths": created_paths.iter().map(|p| normalize_display(p)).collect::<Vec<_>>(),
                    "failed_path": normalize_display(dir),
                });
                return Err(ToolFailure::unknown(format!(
                    "创建目录失败：{reason}；已创建目录：{}",
                    created_paths
                        .iter()
                        .map(|p| normalize_display(p))
                        .collect::<Vec<_>>()
                        .join("、")
                ))
                .with_detail(detail));
            }
        }
    }
    let final_meta = fs::symlink_metadata(&verified.target).map_err(|e| {
        ToolFailure::unknown(format!("创建后无法确认目标目录：{e}"))
    })?;
    if link(&final_meta) || !final_meta.is_dir() {
        return Err(ToolFailure::unknown("创建后目标目录被替换或不是目录"));
    }
    let created_paths: Vec<String> = created_paths.iter().map(|p| normalize_display(p)).collect();
    let receipt = json!({
        "path": normalize_display(&verified.target),
        "dry_run": false,
        "applied": true,
        "created": !created_paths.is_empty(),
        "created_paths": created_paths,
        "already_exists": false,
    });
    ensure_data_size(receipt).map_err(ToolFailure::from)
}

// ---------------------------------------------------------------------------
// move_file
// ---------------------------------------------------------------------------

fn validate_move_args(args: &Value) -> Result<()> {
    ensure_object(args, &["source", "destination", "overwrite", "dry_run"])?;
    req_str(args, "source")?;
    req_str(args, "destination")?;
    opt_bool(args, "overwrite", false)?;
    opt_bool(args, "dry_run", false)?;
    Ok(())
}

fn resolve_destination(root: &Path, raw: &str, full: bool) -> Result<PathBuf> {
    if raw.is_empty() {
        return Err("目标路径不能为空".into());
    }
    let resolved = match resolve(root, raw, full, true) {
        Ok(path) => path,
        Err(error) => {
            if missing_parent(root, raw, full) {
                return Err(format!("目标父目录必须已存在：{error}"));
            }
            return Err(error);
        }
    };
    // resolve 在目标已存在时会 canonicalize 成磁盘实际大小写；保留请求中的最后一级大小写用于大小写重命名。
    let raw_path = Path::new(raw);
    let name = raw_path.file_name().ok_or("目标缺少文件名")?;
    if resolved.exists() {
        if let Some(parent) = resolved.parent() {
            return Ok(parent.join(name));
        }
    }
    Ok(resolved)
}

struct SourceSnapshot {
    kind: &'static str,
    identity: String,
    version: Option<String>,
}

fn capture_source(path: &Path, meta: &fs::Metadata) -> Result<SourceSnapshot> {
    let kind = if meta.is_dir() {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        return Err("仅支持移动普通文件或目录".into());
    };
    let identity = file_identity(path, meta);
    let version = if meta.is_file() {
        Some(content_version(&read_bytes_limited(path)?))
    } else {
        None
    };
    Ok(SourceSnapshot {
        kind,
        identity,
        version,
    })
}

fn validate_destination_parent(dest: &Path) -> Result<()> {
    let parent = dest.parent().ok_or("目标缺少父目录")?;
    let meta = fs::symlink_metadata(parent).map_err(err)?;
    if link(&meta) {
        return Err(link_error());
    }
    if !meta.is_dir() {
        return Err("目标父路径不是目录".into());
    }
    Ok(())
}

fn move_file(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_move_args(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    run_with_ops(c, "move_file", args, dry_run, || move_file_body(c, dry_run))
}

fn move_file_body(c: &Context, dry_run: bool) -> Out<Value> {
    let args = &c.call.arguments;
    let source_raw = req_str(args, "source")?;
    let dest_raw = req_str(args, "destination")?;
    if source_raw.is_empty() || dest_raw.is_empty() {
        return Err(ToolFailure::clean("源和目标路径不能为空"));
    }
    let overwrite = opt_bool(args, "overwrite", false)?;
    // 完全访问下先做盘符初筛，跨卷在目标父目录不存在时也能明确返回 cross_volume_unsupported。
    let dest_is_absolute = Path::new(dest_raw).is_absolute();
    if dest_is_absolute && !c.full {
        return Err(ToolFailure::clean("需要工作区相对路径"));
    }
    let source = resolve_existing(c.root, source_raw, c.full)?;
    check_sensitive(&source)?;
    if let Some(reason) = protected_reason(&source, c.root) {
        return Err(ToolFailure::clean(format!("禁止移动受保护路径（{reason}）")));
    }
    let source_meta = fs::symlink_metadata(&source).map_err(err)?;
    if link(&source_meta) {
        return Err(ToolFailure::clean(link_error()));
    }
    let source_snapshot = capture_source(&source, &source_meta)?;
    let is_dir = source_snapshot.kind == "directory";
    if dest_is_absolute {
        check_drive_pair(&source, Path::new(dest_raw))?;
    }
    let dest = resolve_destination(c.root, dest_raw, c.full)?;
    check_sensitive(&dest)?;
    if let Some(reason) = protected_reason(&dest, c.root) {
        return Err(ToolFailure::clean(format!(
            "禁止覆盖或移动到受保护路径（{reason}）"
        )));
    }
    validate_destination_parent(&dest)?;
    let dest_meta = match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if link(&meta) {
                return Err(ToolFailure::clean(link_error()));
            }
            Some(meta)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(ToolFailure::clean(err(e))),
    };
    let mut case_only = false;
    let mut replaced_file = false;
    let mut dest_version: Option<String> = None;
    if let Some(meta) = &dest_meta {
        // 源与目标是否指向同一磁盘项按规范化路径判定：元数据（长度、时间戳）相同的两个不同文件会被误判。
        let same_identity = match (fs::canonicalize(&source), fs::canonicalize(&dest)) {
            (Ok(a), Ok(b)) => path_eq_ci(&a, &b),
            _ => path_eq_ci(&source, &dest),
        };
        if same_identity {
            let same_parent = match (source.parent(), dest.parent()) {
                (Some(a), Some(b)) => path_eq_ci(a, b),
                _ => false,
            };
            let source_name = source.file_name().map(|n| n.to_os_string());
            let dest_name = dest.file_name().map(|n| n.to_os_string());
            if !same_parent {
                return Err(ToolFailure::clean("目标与源是同一文件，拒绝移动"));
            }
            if source_name == dest_name {
                return Err(ToolFailure::clean("源和目标路径相同"));
            }
            let names_ignore_case = match (&source_name, &dest_name) {
                (Some(a), Some(b)) => a
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&b.to_string_lossy()),
                _ => false,
            };
            if names_ignore_case {
                case_only = true;
            } else {
                return Err(ToolFailure::clean("目标与源是同一文件，拒绝移动"));
            }
        } else {
            if meta.is_dir() {
                return Err(ToolFailure::clean("不能覆盖已有目录"));
            }
            if !meta.is_file() {
                return Err(ToolFailure::clean("目标不是普通文件，不能覆盖"));
            }
            if !overwrite {
                return Err(ToolFailure::clean(
                    "目标已存在，默认禁止覆盖（仅 overwrite=true 且目标是普通文件时允许）",
                ));
            }
            replaced_file = true;
            dest_version = Some(content_version(&read_bytes_limited(&dest)?));
        }
    }
    if is_dir && !case_only && is_same_or_ancestor(&source, &dest) {
        return Err(ToolFailure::clean("不能将目录移入自身子树"));
    }
    // 同卷检查：比较源与目标父目录所在卷。
    let dest_parent = dest.parent().ok_or("目标缺少父目录")?;
    let dest_parent_meta = fs::symlink_metadata(dest_parent).map_err(err)?;
    if link(&dest_parent_meta) || !dest_parent_meta.is_dir() {
        return Err(ToolFailure::clean("目标父路径不是目录"));
    }
    check_drive_pair(&source, &dest)?;
    check_drive_pair(&source, dest_parent)?;
    if dry_run {
        let replaced_files: Vec<String> = if replaced_file {
            vec![normalize_display(&dest)]
        } else {
            Vec::new()
        };
        let preview = json!({
            "source": normalize_display(&source),
            "destination": normalize_display(&dest),
            "kind": source_snapshot.kind,
            "moved": false,
            "replaced": false,
            "will_replace": replaced_file,
            "replaced_files": replaced_files,
            "overwrite": overwrite,
            "dry_run": true,
            "applied": false,
        });
        return ensure_data_size(preview).map_err(ToolFailure::from);
    }
    // 提交前复核源与目标状态。
    let verified_source = resolve_existing(c.root, source_raw, c.full)?;
    let verified_dest = resolve_destination(c.root, dest_raw, c.full)?;
    if verified_source != source || verified_dest != dest {
        return Err(ToolFailure::clean("移动前路径已变化，请重新确认"));
    }
    validate_destination_parent(&verified_dest)?;
    let source_meta_now = fs::symlink_metadata(&verified_source).map_err(err)?;
    if link(&source_meta_now)
        || file_identity(&verified_source, &source_meta_now) != source_snapshot.identity
    {
        return Err(ToolFailure::clean("源在预检后已发生变化，请重新确认"));
    }
    if let Some(version) = &source_snapshot.version {
        if content_version(&read_bytes_limited(&verified_source)?) != *version {
            return Err(ToolFailure::clean("源文件内容在预检后已发生变化，请重新确认"));
        }
    }
    match fs::symlink_metadata(&verified_dest) {
        Ok(meta) => {
            if link(&meta) {
                return Err(ToolFailure::clean(link_error()));
            }
            if !case_only {
                if !replaced_file {
                    return Err(ToolFailure::clean("目标在预检后出现，拒绝覆盖"));
                }
                match &dest_version {
                    Some(expected) => {
                        if content_version(&read_bytes_limited(&verified_dest)?) != *expected {
                            return Err(ToolFailure::clean("覆盖目标在预检后已发生变化，请重新确认"));
                        }
                    }
                    None => return Err(ToolFailure::clean("目标状态已变化，请重新确认")),
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !case_only && dest_meta.is_some() {
                return Err(ToolFailure::clean("覆盖目标在预检后已消失，请重新确认"));
            }
        }
        Err(e) => return Err(ToolFailure::clean(err(e))),
    }
    let rename_result: std::result::Result<(), (String, bool)> = if case_only {
        let parent = source.parent().ok_or("缺少父目录")?;
        let temp = parent.join(format!(".ihub-rename-{}.tmp", uuid::Uuid::new_v4()));
        match fs::rename(&source, &temp) {
            Ok(()) => match fs::rename(&temp, &dest) {
                Ok(()) => Ok(()),
                Err(e) => match fs::rename(&temp, &source) {
                    Ok(()) => Err((format!("大小写重命名失败：{e}"), false)),
                    Err(rollback_error) => Err((
                        format!(
                            "大小写重命名失败且回滚失败（临时路径 {}）：{e}；回滚：{rollback_error}",
                            normalize_display(&temp)
                        ),
                        true,
                    )),
                },
            },
            Err(e) => Err((format!("无法移动（文件可能被占用或权限不足）：{e}"), false)),
        }
    } else {
        fs::rename(&source, &dest).map_err(|e| {
            let message = if e.raw_os_error() == Some(17) {
                cross_volume_error()
            } else {
                format!("无法移动（文件可能被占用或权限不足）：{e}")
            };
            (message, false)
        })
    };
    if let Err((message, unknown)) = rename_result {
        if !unknown && fs::symlink_metadata(&source).is_err() {
            return Err(ToolFailure::unknown(format!(
                "移动结果无法确认：{message}"
            )));
        }
        return Err(if unknown {
            ToolFailure::unknown(message)
        } else {
            ToolFailure::clean(message)
        });
    }
    if case_only {
        let dest_parent = dest.parent().ok_or("目标缺少父目录")?;
        let dest_name = dest.file_name().map(|n| n.to_os_string());
        let source_name = source.file_name().map(|n| n.to_os_string());
        let dest_has_exact = dest_name
            .as_ref()
            .map(|name| dir_has_exact_name(dest_parent, name))
            .unwrap_or(false);
        let source_still_exact = source_name
            .as_ref()
            .map(|name| dir_has_exact_name(dest_parent, name))
            .unwrap_or(false);
        if !dest_has_exact || source_still_exact {
            return Err(ToolFailure::unknown(
                "大小写重命名后无法确认目录项名称，结果无法确认",
            ));
        }
    } else {
        if fs::symlink_metadata(&source).is_ok() {
            return Err(ToolFailure::unknown("移动后源路径仍然存在，结果无法确认"));
        }
        if fs::symlink_metadata(&dest).is_err() {
            return Err(ToolFailure::unknown("移动后目标路径不存在，结果无法确认"));
        }
    }
    let replaced_files: Vec<String> = if replaced_file {
        vec![normalize_display(&dest)]
    } else {
        Vec::new()
    };
    let receipt = json!({
        "source": normalize_display(&source),
        "destination": normalize_display(&dest),
        "kind": source_snapshot.kind,
        "moved": true,
        "replaced": replaced_file,
        "replaced_files": replaced_files,
        "overwrite": overwrite,
        "dry_run": false,
        "applied": true,
    });
    ensure_data_size(receipt).map_err(ToolFailure::from)
}

// ---------------------------------------------------------------------------
// delete_file（Windows 回收站）
// ---------------------------------------------------------------------------

type RecycleBackend = fn(&Path) -> Result<()>;

thread_local! {
    static RECYCLE_BACKEND: RefCell<Option<RecycleBackend>> = RefCell::new(None);
}

#[cfg(test)]
thread_local! {
    static DELETE_VERIFY_HOOK: RefCell<Option<fn()>> = RefCell::new(None);
}

#[cfg(test)]
pub(crate) fn with_delete_verify_hook<T>(hook: Option<fn()>, f: impl FnOnce() -> T) -> T {
    let previous = DELETE_VERIFY_HOOK.with(|cell| cell.replace(hook));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    DELETE_VERIFY_HOOK.with(|cell| {
        cell.replace(previous);
    });
    match result {
        Ok(value) => value,
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

#[cfg(test)]
fn hook_before_delete_verify() {
    let hook = DELETE_VERIFY_HOOK.with(|cell| *cell.borrow());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(not(test))]
fn hook_before_delete_verify() {}

/// 仅供测试或集成阶段替换回收站后端（例如故障注入），默认使用系统回收站 API。
#[cfg(test)]
pub(crate) fn with_recycle_backend<T>(backend: RecycleBackend, f: impl FnOnce() -> T) -> T {
    let previous = RECYCLE_BACKEND.with(|cell| cell.replace(Some(backend)));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    RECYCLE_BACKEND.with(|cell| {
        *cell.borrow_mut() = previous;
    });
    match result {
        Ok(value) => value,
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

fn recycle_backend() -> RecycleBackend {
    let configured = RECYCLE_BACKEND.with(|cell| *cell.borrow());
    configured.unwrap_or(recycle_system)
}

#[cfg(windows)]
fn recycle_system(path: &Path) -> Result<()> {
    use windows::{
        core::HSTRING,
        Win32::{
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, IBindCtx,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                FileOperation, IFileOperation, IFileOperationProgressSink, IShellItem,
                SHCreateItemFromParsingName, SHQueryRecycleBinW, SHQUERYRBINFO, FOF_ALLOWUNDO,
                FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOFX_RECYCLEONDELETE,
            },
        },
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    let display = normalize_display(path);
    let root = volume_root(path)?;
    let root_hstring = HSTRING::from(root.as_str());
    let mut before_info = SHQUERYRBINFO {
        cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
        i64Size: 0,
        i64NumItems: 0,
    };
    let before_items = unsafe {
        SHQueryRecycleBinW(&root_hstring, &mut before_info)
            .map_err(|e| format!("该卷不支持回收站，拒绝删除（不会改为永久删除）：{e}"))?;
        before_info.i64NumItems
    };
    let com_initialized = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok() };
    if !com_initialized {
        return Err("无法初始化系统回收站所需的 COM 环境".into());
    }
    let _guard = ComGuard(true);
    let operation = (|| -> Result<()> {
        let op: IFileOperation =
            unsafe { CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER) }
                .map_err(|e| format!("无法创建回收站操作：{e}"))?;
        let flags =
            FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOFX_RECYCLEONDELETE;
        unsafe {
            op.SetOperationFlags(flags)
                .map_err(|e| format!("回收站操作参数设置失败：{e}"))?;
        }
        let item: IShellItem = unsafe {
            SHCreateItemFromParsingName(&HSTRING::from(display.as_str()), None::<&IBindCtx>)
        }
        .map_err(|e| format!("无法定位待回收目标：{e}"))?;
        unsafe {
            op.DeleteItem(&item, None::<&IFileOperationProgressSink>)
                .map_err(|e| format!("系统回收站拒绝删除：{e}"))?;
            op.PerformOperations()
                .map_err(|e| format!("系统回收站操作失败：{e}"))?;
            let aborted = op
                .GetAnyOperationsAborted()
                .map_err(|e| format!("无法确认回收站操作结果：{e}"))?;
            if aborted.as_bool() {
                return Err("系统回收站操作被取消或中止".into());
            }
        }
        Ok(())
    })();
    operation?;
    if fs::symlink_metadata(path).is_ok() {
        return Err("系统回收站未删除目标，结果无法确认".into());
    }
    let mut after_info = SHQUERYRBINFO {
        cbSize: std::mem::size_of::<SHQUERYRBINFO>() as u32,
        i64Size: 0,
        i64NumItems: 0,
    };
    if unsafe { SHQueryRecycleBinW(&root_hstring, &mut after_info) }.is_ok()
        && after_info.i64NumItems <= before_items
    {
        return Err("无法确认目标已进入回收站".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn recycle_system(_path: &Path) -> Result<()> {
    Err("当前版本仅在 Windows 上支持系统回收站".into())
}

struct TreeScan {
    count: u64,
    truncated: bool,
    fingerprint: u64,
}

fn scan_tree(target: &Path, preview_limit: Option<usize>) -> Result<TreeScan> {
    let mut count: u64 = 0;
    let mut fingerprint: u64 = 0;
    let mut stack = vec![target.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut entries: Vec<fs::DirEntry> = fs::read_dir(&dir)
            .map_err(|e| format!("无法读取目录 {}：{e}", normalize_display(&dir)))?
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(err)?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if let Some(limit) = preview_limit {
                if count as usize >= limit {
                    return Ok(TreeScan {
                        count,
                        truncated: true,
                        fingerprint,
                    });
                }
            }
            if count as usize >= HARD_TREE_LIMIT {
                return Err(format!(
                    "目录项超过 {HARD_TREE_LIMIT} 个，无法完成递归预检，拒绝删除"
                ));
            }
            let path = entry.path();
            let rel = path
                .strip_prefix(target)
                .map_err(err)?
                .to_string_lossy()
                .replace('\\', "/");
            let meta = fs::symlink_metadata(&path)
                .map_err(|e| format!("无法判定子树 {rel}：{e}"))?;
            if link(&meta) {
                return Err(format!("递归预检遇到链接或重解析点：{rel}"));
            }
            if sensitive(&path) {
                return Err(format!("递归预检遇到敏感路径：{rel}"));
            }
            let kind = if meta.is_dir() {
                "dir"
            } else if meta.is_file() {
                "file"
            } else {
                return Err(format!("无法判定对象类型：{rel}"));
            };
            count += 1;
            fingerprint ^= fnv_pair(format!("{rel}|{kind}|{}", file_identity(&path, &meta)).as_bytes()).0;
            if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(TreeScan {
        count,
        truncated: false,
        fingerprint,
    })
}

fn delete_identity(path: &Path, meta: &fs::Metadata, recursive_scan: Option<u64>) -> String {
    let base = file_identity(path, meta);
    match recursive_scan {
        Some(tree) => format!("{base}|tree:{tree:016x}"),
        None => base,
    }
}

fn validate_delete_args(args: &Value) -> Result<()> {
    ensure_object(args, &["path", "recursive", "dry_run"])?;
    req_str(args, "path")?;
    opt_bool(args, "recursive", false)?;
    opt_bool(args, "dry_run", false)?;
    Ok(())
}

fn delete_file(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_delete_args(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    run_with_ops(c, "delete_file", args, dry_run, || delete_file_body(c, dry_run))
}

fn delete_file_body(c: &Context, dry_run: bool) -> Out<Value> {
    let args = &c.call.arguments;
    let raw_path = req_str(args, "path")?;
    if raw_path.is_empty() {
        return Err(ToolFailure::clean("路径不能为空"));
    }
    let recursive = opt_bool(args, "recursive", false)?;
    let target = match resolve_existing(c.root, raw_path, c.full) {
        Ok(path) => path,
        Err(error) => {
            if let Ok(candidate) = resolve(c.root, raw_path, c.full, true) {
                if fs::symlink_metadata(&candidate).is_err() {
                    if let Some(reason) = protected_reason(&candidate, c.root) {
                        return Err(ToolFailure::clean(format!(
                            "禁止删除受保护路径（{reason}）"
                        )));
                    }
                    if sensitive(&candidate) {
                        return Err(ToolFailure::clean("拒绝访问敏感路径"));
                    }
                    return Err(ToolFailure::clean(format!(
                        "未找到目标：{}",
                        normalize_display(&candidate)
                    )));
                }
            }
            return Err(ToolFailure::clean(error));
        }
    };
    if let Some(reason) = protected_reason(&target, c.root) {
        return Err(ToolFailure::clean(format!("禁止删除受保护路径（{reason}）")));
    }
    check_sensitive(&target)?;
    let meta = fs::symlink_metadata(&target).map_err(err)?;
    if link(&meta) {
        return Err(ToolFailure::clean(link_error()));
    }
    let kind = if meta.is_dir() {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        return Err(ToolFailure::clean("仅支持删除普通文件或目录"));
    };
    let mut scan_fingerprint: Option<u64> = None;
    let mut affected_count: u64 = 1;
    let mut truncated = false;
    if meta.is_dir() {
        if !recursive {
            let mut entries = fs::read_dir(&target).map_err(err)?;
            if entries.next().is_some() {
                return Err(ToolFailure::clean(
                    "目录非空，需要 recursive=true 才可移入回收站",
                ));
            }
        } else {
            let scan = if dry_run {
                scan_tree(&target, Some(PREVIEW_TREE_LIMIT))?
            } else {
                scan_tree(&target, None)?
            };
            affected_count = 1 + scan.count;
            truncated = scan.truncated;
            scan_fingerprint = Some(scan.fingerprint);
        }
    }
    let planned_identity = delete_identity(&target, &meta, scan_fingerprint);
    if dry_run {
        let preview = json!({
            "path": normalize_display(&target),
            "kind": kind,
            "recursive": recursive,
            "recycled": false,
            "affected_count": affected_count,
            "affected_count_is_lower_bound": truncated,
            "dry_run": true,
            "applied": false,
        });
        return ensure_data_size(preview).map_err(ToolFailure::from);
    }
    hook_before_delete_verify();
    // 执行前完整复核目标身份，避免预检后被替换。
    let meta_now = fs::symlink_metadata(&target).map_err(err)?;
    if link(&meta_now) {
        return Err(ToolFailure::clean(link_error()));
    }
    let mut scan_now: Option<u64> = None;
    let mut affected_now: u64 = 1;
    if meta_now.is_dir() && recursive {
        let scan = scan_tree(&target, None)?;
        affected_now = 1 + scan.count;
        scan_now = Some(scan.fingerprint);
    } else if meta_now.is_dir() {
        let mut entries = fs::read_dir(&target).map_err(err)?;
        if entries.next().is_some() {
            return Err(ToolFailure::clean("目录在预检后变为非空，请重新确认"));
        }
    }
    if delete_identity(&target, &meta_now, scan_now) != planned_identity || affected_now != affected_count {
        return Err(ToolFailure::clean("预检后目标身份已变化，请重新确认"));
    }
    let backend = recycle_backend();
    match backend(&target) {
        Ok(()) => {
            if fs::symlink_metadata(&target).is_ok() {
                return Err(ToolFailure::unknown(
                    "回收站操作返回成功但目标仍存在，结果无法确认",
                ));
            }
            let receipt = json!({
                "path": normalize_display(&target),
                "kind": kind,
                "recursive": recursive,
                "recycled": true,
                "affected_count": affected_now,
                "affected_count_is_lower_bound": false,
                "dry_run": false,
                "applied": true,
            });
            ensure_data_size(receipt).map_err(ToolFailure::from)
        }
        Err(error) => {
            if fs::symlink_metadata(&target).is_err() {
                return Err(ToolFailure::unknown(format!(
                    "回收站操作失败且目标已缺失，结果无法确认：{error}"
                )));
            }
            return Err(ToolFailure::clean(format!(
                "无法移入系统回收站，未执行永久删除：{error}"
            )));
        }
    }
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

fn string_param(description: &str) -> Value {
    json!({"type": "string", "description": description})
}

fn bool_param(description: &str) -> Value {
    json!({"type": "boolean", "default": false, "description": description})
}

fn object_schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

pub fn tools() -> Vec<super::registry::Tool> {
    vec![
        super::registry::Tool {
            name: "write_file",
            description: "写入工作区内的 UTF-8 文本文件，可保留原 BOM 与换行格式并预览差异",
            parameters: object_schema(
                json!({
                    "path": string_param("工作区相对路径；完全访问下也可为绝对路径"),
                    "content": string_param("UTF-8 文本内容"),
                    "create_only": bool_param("仅在目标不存在时创建，目标已存在则失败"),
                    "expected_version": {
                        "type": "string",
                        "minLength": 1,
                        "description": "期望的文件当前版本；不一致时拒绝写入"
                    },
                    "newline": {
                        "type": "string",
                        "enum": ["preserve", "lf", "crlf"],
                        "default": "preserve",
                        "description": "换行风格；preserve 保留原文件风格，新文件默认 LF"
                    },
                    "dry_run": bool_param("仅生成预览，不写入文件")
                }),
                &["path", "content"],
            ),
            risk: super::registry::Risk::Write,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: super::registry::PathRule::Create,
            execute: write_file,
        },
        super::registry::Tool {
            name: "edit_file",
            description: "按原文精确匹配替换文件文本，可要求全部匹配数量并预览差异",
            parameters: object_schema(
                json!({
                    "path": string_param("工作区相对路径；完全访问下也可为绝对路径"),
                    "old_text": {"type": "string", "minLength": 1, "description": "需要精确匹配的原文"},
                    "new_text": string_param("替换后的文本；为空时仅删除匹配文本"),
                    "expected_matches": {
                        "type": "integer",
                        "minimum": 1,
                        "default": 1,
                        "description": "期望的非重叠匹配数量；不相等时不修改文件"
                    },
                    "expected_version": {
                        "type": "string",
                        "minLength": 1,
                        "description": "期望的文件当前版本；不一致时拒绝修改"
                    },
                    "dry_run": bool_param("仅生成预览，不修改文件")
                }),
                &["path", "old_text", "new_text"],
            ),
            risk: super::registry::Risk::Write,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: super::registry::PathRule::Existing,
            execute: edit_file,
        },
        super::registry::Tool {
            name: "create_directory",
            description: "创建目录，可逐级检查祖先并在提交前复核路径",
            parameters: object_schema(
                json!({
                    "path": string_param("工作区相对路径；完全访问下也可为绝对路径"),
                    "parents": bool_param("是否递归创建缺失的父目录"),
                    "exist_ok": {
                        "type": "boolean",
                        "default": true,
                        "description": "目标目录已存在时是否视为成功"
                    },
                    "dry_run": bool_param("仅生成预览，不创建目录")
                }),
                &["path"],
            ),
            risk: super::registry::Risk::Write,
            execution: "desktop",
            revision: "1",
            supported_modes: ALL_MODES,
            path_rule: super::registry::PathRule::None,
            execute: create_directory,
        },
        super::registry::Tool {
            name: "move_file",
            description: "同卷移动或重命名文件与目录，默认禁止覆盖已有目标",
            parameters: object_schema(
                json!({
                    "source": string_param("待移动的源路径"),
                    "destination": string_param("目标完整新路径"),
                    "overwrite": bool_param("仅当目标是普通文件时是否允许覆盖"),
                    "dry_run": bool_param("仅生成预览，不移动文件")
                }),
                &["source", "destination"],
            ),
            risk: super::registry::Risk::Write,
            execution: "desktop",
            revision: "1",
            supported_modes: ALL_MODES,
            path_rule: super::registry::PathRule::None,
            execute: move_file,
        },
        super::registry::Tool {
            name: "delete_file",
            description: "将文件或目录移入系统回收站，不提供永久删除",
            parameters: object_schema(
                json!({
                    "path": string_param("待移入回收站的工作区相对路径；完全访问下也可为绝对路径"),
                    "recursive": bool_param("是否递归处理非空目录"),
                    "dry_run": bool_param("仅生成预览，不删除文件")
                }),
                &["path"],
            ),
            risk: super::registry::Risk::Write,
            execution: "desktop",
            revision: "1",
            supported_modes: ALL_MODES,
            path_rule: super::registry::PathRule::None,
            execute: delete_file,
        },
    ]
}
