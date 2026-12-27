//! 统一路径守卫：单路径与双路径共用。
//!
//! 拒绝设备路径、备用数据流、目录穿越与重解析点绕行；新路径从最近已存在的父目录验证；
//! 提交前可复核父目录身份与目标版本；多路径按规范路径排序后统一加锁。
//! 本模块只提供守卫，不注册工具。

use super::*;
use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::sync::Condvar;

/// 受限模式不得越出工作区；完全访问仍遵守敏感路径与系统保护。
pub fn sensitive_path(path: &Path) -> bool {
    sensitive(path)
}

/// 系统保护路径：磁盘根目录与常见系统目录，任何模式都不允许工具直接读写。
pub fn system_protected(path: &Path) -> bool {
    let lower = normalize(path).replace('/', "\\").to_ascii_lowercase();
    #[cfg(windows)]
    {
        let trimmed = lower.trim_end_matches('\\');
        let bytes = trimmed.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return true;
        }
        for dir in system_directories() {
            let dir = dir.trim_end_matches(['\\', '/']).to_ascii_lowercase();
            if dir.is_empty() {
                continue;
            }
            if lower == dir || lower.starts_with(&format!("{dir}\\")) {
                return true;
            }
        }
    }
    #[cfg(not(windows))]
    {
        for dir in ["/etc", "/proc", "/sys", "/dev", "/boot", "/root"] {
            if lower == dir || lower.starts_with(&format!("{dir}/")) {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
fn system_directories() -> Vec<String> {
    let mut dirs = vec![
        r"C:\Windows".to_owned(),
        r"C:\Program Files".to_owned(),
        r"C:\Program Files (x86)".to_owned(),
        r"C:\ProgramData".to_owned(),
        r"C:\System Volume Information".to_owned(),
        r"C:\$Recycle.Bin".to_owned(),
        r"C:\Recovery".to_owned(),
        r"C:\Boot".to_owned(),
    ];
    for key in [
        "SystemRoot",
        "windir",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
    ] {
        if let Some(value) = env::var_os(key) {
            let value = value.to_string_lossy().into_owned();
            if !value.is_empty() {
                dirs.push(value);
            }
        }
    }
    dirs
}

fn windows_reserved(name: &str) -> bool {
    let trimmed = name.trim_end_matches([' ', '.']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$"
    ) || (stem.len() == 4
        && (stem.starts_with("com") || stem.starts_with("lpt"))
        && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

/// 在真正访问文件系统前拒绝明显非法的输入，避免用文件系统错误泄露工作区外状态。
fn validate_raw(raw: &str, full: bool) -> Result<()> {
    if raw.is_empty() || raw.contains('\0') {
        return Err("非法路径".into());
    }
    // `\\` / `//` 覆盖 UNC、`\\?\` 与 `\\.\` 设备路径。
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err("禁止设备路径或网络路径".into());
    }
    let path = Path::new(raw);
    if path.is_absolute() && !full {
        return Err("需要工作区相对路径".into());
    }
    if !full {
        // 单斜杠开头的根相对路径在 Windows 上不属于工作区相对路径。
        if raw.starts_with('\\') || raw.starts_with('/') {
            return Err("需要工作区相对路径".into());
        }
        if path.components().any(|part| matches!(part, Component::Prefix(_))) {
            return Err("需要工作区相对路径".into());
        }
    }
    Ok(())
}

/// 解析既有或待创建路径。`create=true` 时从最近已存在的父目录验证剩余分量。
pub fn resolve(root: &Path, raw: &str, full: bool, create: bool) -> Result<PathBuf> {
    validate_raw(raw, full)?;
    // 敏感路径在触碰文件系统前拒绝，避免用“存在/不存在”差异泄露状态。
    if sensitive(Path::new(raw)) {
        return Err("授权策略拒绝访问敏感路径".into());
    }
    let root = root
        .canonicalize()
        .map_err(|e| format!("工作目录不可用：{e}"))?;
    let path = Path::new(raw);
    let absolute = path.is_absolute();
    let mut dest = if absolute {
        PathBuf::new()
    } else {
        root.clone()
    };
    let mut existing: Option<PathBuf> = if absolute { None } else { Some(root.clone()) };
    let mut missing = false;
    for part in path.components() {
        match part {
            Component::Prefix(prefix) => {
                if !(full && absolute) {
                    return Err("需要工作区相对路径".into());
                }
                match prefix.kind() {
                    std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_) => {}
                    _ => return Err("禁止设备路径".into()),
                }
                dest.push(part);
            }
            Component::RootDir => {
                if !(full && absolute) {
                    return Err("需要工作区相对路径".into());
                }
                dest.push(part);
                if let Ok(meta) = fs::symlink_metadata(&dest) {
                    if link(&meta) {
                        return Err("禁止链接和重解析点".into());
                    }
                    existing = Some(dest.clone());
                }
            }
            Component::CurDir => {}
            Component::ParentDir => return Err("禁止路径穿越".into()),
            Component::Normal(value) => {
                let text = value.to_string_lossy();
                if text.contains(':') {
                    return Err("禁止备用数据流".into());
                }
                if text.contains('\\') || text.contains('/') || text.contains('\0') {
                    return Err("非法路径".into());
                }
                if text.ends_with([' ', '.']) || windows_reserved(&text) {
                    return Err("非法路径".into());
                }
                dest.push(value);
                if missing {
                    continue;
                }
                match fs::symlink_metadata(&dest) {
                    Ok(meta) => {
                        if link(&meta) {
                            return Err("禁止链接和重解析点".into());
                        }
                        existing = Some(dest.clone());
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => missing = true,
                    Err(e) if e.kind() == ErrorKind::NotADirectory => {
                        return Err("父级路径不是目录".into())
                    }
                    Err(e) => return Err(err(e)),
                }
            }
        }
    }
    if !missing {
        let real = dest.canonicalize().map_err(|e| match e.kind() {
            ErrorKind::NotFound => "路径不存在".to_owned(),
            ErrorKind::PermissionDenied => "无法访问路径".to_owned(),
            _ => format!("无法访问路径：{e}"),
        })?;
        if !full && !real.starts_with(&root) {
            return Err("超出允许目录".into());
        }
        return Ok(real);
    }
    if !create {
        return Err("路径不存在".into());
    }
    let base = existing.ok_or("无法确定已存在的父目录")?;
    let base_real = base
        .canonicalize()
        .map_err(|e| format!("父目录不可用：{e}"))?;
    let suffix = dest.strip_prefix(&base).map_err(err)?;
    let real = base_real.join(suffix);
    if !full && !real.starts_with(&root) {
        return Err("超出允许目录".into());
    }
    Ok(real)
}

/// 校验一个已解析目标是否允许当前工具访问。
pub fn check_target(root: &Path, path: &Path, full: bool) -> Result<()> {
    if sensitive_path(path) {
        return Err("授权策略拒绝访问敏感路径".into());
    }
    if system_protected(path) {
        return Err("拒绝访问系统保护路径".into());
    }
    if !full {
        let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if !path.starts_with(&root) {
            return Err("超出允许目录".into());
        }
    }
    Ok(())
}

/// 原生层提供的不透明文件版本值，用于读取续页与后续编辑冲突检查。
pub fn file_version(meta: &fs::Metadata) -> String {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        format!(
            "w1-{:x}-{:x}-{:x}-{:x}",
            meta.creation_time(),
            meta.last_write_time(),
            meta.file_size(),
            meta.file_attributes()
        )
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "u1-{:x}-{:x}-{:x}-{:x}-{:x}",
            meta.dev(),
            meta.ino(),
            meta.mtime(),
            meta.mtime_nsec() as u64,
            meta.size()
        )
    }
}

fn parent_identity(path: &Path, meta: &fs::Metadata) -> String {
    let canonical = normalize(path).replace('/', "\\").to_ascii_lowercase();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        format!("{canonical}|{:x}|{:x}", meta.creation_time(), meta.file_attributes())
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{canonical}|{:x}|{:x}", meta.dev(), meta.ino())
    }
}

/// 目标路径守卫：解析路径并在提交前复核父目录身份与目标版本。
pub struct PathGuard {
    target: PathBuf,
    parent: PathBuf,
    parent_id: String,
    target_version: Option<String>,
}

impl PathGuard {
    /// 捕获已经由调用方解析并校验过的目标。
    pub fn capture(target: PathBuf) -> Result<Self> {
        let meta = match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if link(&meta) {
                    return Err("禁止链接和重解析点".into());
                }
                Some(meta)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => {
                return Err("无法访问目标路径".into())
            }
            Err(e) if e.kind() == ErrorKind::NotADirectory => {
                return Err("父级路径不是目录".into())
            }
            Err(e) => return Err(format!("无法访问目标路径：{e}")),
        };
        let parent = target.parent().ok_or("目标路径缺少父目录")?.to_path_buf();
        let parent_meta = fs::symlink_metadata(&parent).map_err(|e| match e.kind() {
            ErrorKind::NotFound => "父目录不存在".to_owned(),
            ErrorKind::PermissionDenied => "无法访问父目录".to_owned(),
            _ => format!("无法访问父目录：{e}"),
        })?;
        if link(&parent_meta) {
            return Err("禁止链接和重解析点".into());
        }
        Ok(Self {
            target,
            parent_id: parent_identity(&parent, &parent_meta),
            parent,
            target_version: meta.as_ref().map(file_version),
        })
    }

    pub fn verify_parent(&self) -> Result<()> {
        let meta = fs::symlink_metadata(&self.parent).map_err(|_| "父目录已变化，请重试".to_owned())?;
        if link(&meta) {
            return Err("禁止链接和重解析点".into());
        }
        if parent_identity(&self.parent, &meta) != self.parent_id {
            return Err("父目录已变化，请重新确认".into());
        }
        Ok(())
    }

    pub fn verify_target(&self) -> Result<()> {
        match (fs::symlink_metadata(&self.target), &self.target_version) {
            (Ok(meta), Some(version)) => {
                if link(&meta) {
                    return Err("禁止链接和重解析点".into());
                }
                if &file_version(&meta) != version {
                    return Err("目标文件已变化，请重试".into());
                }
            }
            (Ok(_), None) => return Err("目标路径已被其他进程创建，请重试".into()),
            (Err(e), Some(_)) => {
                return Err(match e.kind() {
                    ErrorKind::NotFound => "目标文件已不存在".into(),
                    ErrorKind::PermissionDenied => "无法访问目标文件".into(),
                    _ => format!("无法访问目标文件：{e}"),
                })
            }
            (Err(e), None) if e.kind() == ErrorKind::NotFound => {}
            (Err(e), None) => {
                return Err(match e.kind() {
                    ErrorKind::PermissionDenied => "无法访问父目录".into(),
                    _ => format!("无法访问目标路径：{e}"),
                })
            }
        }
        Ok(())
    }

    /// 提交前复核：父目录身份未变且目标仍处于捕获时的版本（或仍不存在）。
    pub fn verify_before_commit(&self) -> Result<()> {
        self.verify_parent()?;
        self.verify_target()
    }
}

static PATH_LOCKS: LazyLock<(Mutex<BTreeSet<String>>, Condvar)> =
    LazyLock::new(|| (Mutex::new(BTreeSet::new()), Condvar::new()));

/// 按规范路径排序并去重后同时持有的一组路径锁。
pub struct PathLocks {
    keys: Vec<String>,
}

impl PathLocks {
    pub fn acquire<'a, I>(paths: I) -> Result<Self>
    where
        I: IntoIterator<Item = &'a Path>,
    {
        let mut keys: Vec<String> = paths
            .into_iter()
            .map(|p| normalize(p).replace('/', "\\").to_ascii_lowercase())
            .collect();
        keys.sort();
        keys.dedup();
        if keys.is_empty() {
            return Ok(Self { keys });
        }
        let (lock, ready) = &*PATH_LOCKS;
        let mut held = lock.lock().map_err(err)?;
        loop {
            if keys.iter().all(|key| !held.contains(key)) {
                for key in &keys {
                    held.insert(key.clone());
                }
                return Ok(Self { keys });
            }
            held = ready.wait(held).map_err(err)?;
        }
    }
}

impl Drop for PathLocks {
    fn drop(&mut self) {
        if self.keys.is_empty() {
            return;
        }
        if let Ok(mut held) = PATH_LOCKS.0.lock() {
            for key in &self.keys {
                held.remove(key);
            }
            PATH_LOCKS.1.notify_all();
        }
    }
}
