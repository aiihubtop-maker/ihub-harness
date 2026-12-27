//! 环境白名单工具：只返回 OS 名称、版本、架构、可用 Shell 类型与受支持运行时的识别状态。
//!
//! 不提供按变量名取值接口，不导出环境变量、PATH、用户名、主机名、IP、启动参数、令牌、
//! 凭据或安装完整路径；不执行工作区中的同名程序、用户脚本、插件或版本探测命令，
//! 拿不到可靠版本时返回 null。注册表聚合在集成阶段接入，本模块暂由单元测试直接调用。
#![allow(dead_code)]

use super::files;
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde_json::Value;
use std::path::{Path, PathBuf};

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
const SECTIONS: &[&str] = &["os", "shells", "runtimes"];
const RUNTIMES: &[&str] = &["git", "node", "python", "go", "rust"];

struct RuntimeInfo {
    available: Option<bool>,
    version: Option<String>,
}

fn os_name() -> &'static str {
    if cfg!(windows) {
        "Windows"
    } else {
        std::env::consts::OS
    }
}

fn arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "x86",
        "arm" => "arm",
        other => other,
    }
}

fn os_info() -> Value {
    json!({
        "name": os_name(),
        "version": os_version(),
        "arch": arch_name(),
    })
}

/// 判断路径是否位于工作区之内（用于跳过工作区中的同名可执行文件）。
pub(crate) fn is_within_workspace(path: &Path, root: &Path) -> bool {
    let path = normalize(path).replace('/', "\\");
    let path = path.trim_end_matches('\\').to_ascii_lowercase();
    let root = normalize(root).replace('/', "\\");
    let root = root.trim_end_matches('\\').to_ascii_lowercase();
    if root.is_empty() {
        return false;
    }
    path == root || path.starts_with(&format!("{root}\\"))
}

// ---------- 系统原生信息（不启动 Shell） ----------

#[cfg(windows)]
fn os_version() -> Option<String> {
    #[repr(C)]
    struct OsVersionInfoW {
        dw_os_version_info_size: u32,
        dw_major_version: u32,
        dw_minor_version: u32,
        dw_build_number: u32,
        dw_platform_id: u32,
        sz_csd_version: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(version_information: *mut OsVersionInfoW) -> i32;
    }
    let mut info: OsVersionInfoW = unsafe { std::mem::zeroed() };
    info.dw_os_version_info_size = std::mem::size_of::<OsVersionInfoW>() as u32;
    let status = unsafe { RtlGetVersion(&mut info) };
    if status != 0 {
        return None;
    }
    Some(format!(
        "{}.{}.{}",
        info.dw_major_version, info.dw_minor_version, info.dw_build_number
    ))
}

#[cfg(not(windows))]
fn os_version() -> Option<String> {
    None
}

#[cfg(windows)]
fn available_shells() -> Vec<&'static str> {
    let Some(root) = env::var_os("SystemRoot").map(PathBuf::from) else {
        return Vec::new();
    };
    let system32 = root.join("System32");
    let mut shells = Vec::new();
    if system32
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
        .is_file()
    {
        shells.push("powershell");
    }
    if system32.join("cmd.exe").is_file() {
        shells.push("cmd");
    }
    shells
}

#[cfg(not(windows))]
fn available_shells() -> Vec<&'static str> {
    Vec::new()
}

// ---------- 可信安装元数据（文件版本资源 / 注册表 / 固定安装目录 / PATH） ----------

#[cfg(windows)]
#[allow(non_snake_case)]
mod win {
    use super::*;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            hkey: usize,
            lpSubKey: *const u16,
            ulOptions: u32,
            samDesired: u32,
            phkResult: *mut usize,
        ) -> i32;
        fn RegQueryValueExW(
            hkey: usize,
            lpValueName: *const u16,
            lpReserved: *mut u32,
            lpType: *mut u32,
            lpData: *mut u8,
            lpcbData: *mut u32,
        ) -> i32;
        fn RegCloseKey(hkey: usize) -> i32;
    }

    #[link(name = "version")]
    extern "system" {
        fn GetFileVersionInfoSizeW(lptstrFilename: *const u16, lpdwHandle: *mut u32) -> u32;
        fn GetFileVersionInfoW(
            lptstrFilename: *const u16,
            dwHandle: u32,
            dwLen: u32,
            lpData: *mut std::ffi::c_void,
        ) -> i32;
        fn VerQueryValueW(
            pBlock: *const std::ffi::c_void,
            lpSubBlock: *const u16,
            lplpBuffer: *mut *mut std::ffi::c_void,
            puLen: *mut u32,
        ) -> i32;
    }

    // 与 Windows SDK 预定义 HKEY 一致：32 位符号扩展到指针宽度。
    const HKEY_LOCAL_MACHINE: usize = (-2147483646i32) as isize as usize;
    const HKEY_CURRENT_USER: usize = (-2147483647i32) as isize as usize;
    const KEY_READ: u32 = 0x20019;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 读取注册表默认值（REG_SZ / REG_EXPAND_SZ），仅用于定位可信安装的 App Paths。
    pub(super) fn query_default_sz(hive: usize, subkey: &str) -> Option<String> {
        let key = wide(subkey);
        let mut handle: usize = 0;
        let opened = unsafe { RegOpenKeyExW(hive, key.as_ptr(), 0, KEY_READ, &mut handle) };
        if opened != 0 || handle == 0 {
            return None;
        }
        let mut value_type = 0u32;
        let mut size = 0u32;
        let sized = unsafe {
            RegQueryValueExW(
                handle,
                std::ptr::null(),
                std::ptr::null_mut(),
                &mut value_type,
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if sized != 0 || size == 0 || size > 65536 || !matches!(value_type, 1 | 2) {
            unsafe { RegCloseKey(handle) };
            return None;
        }
        let mut data = vec![0u8; size as usize];
        let mut read = size;
        let queried = unsafe {
            RegQueryValueExW(
                handle,
                std::ptr::null(),
                std::ptr::null_mut(),
                &mut value_type,
                data.as_mut_ptr(),
                &mut read,
            )
        };
        unsafe { RegCloseKey(handle) };
        if queried != 0 {
            return None;
        }
        let units: Vec<u16> = data
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
        String::from_utf16(&units[..end]).ok()
    }

    pub(super) fn app_path_candidate(exe: &str) -> Option<PathBuf> {
        let subkey = format!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe}");
        for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Some(value) = query_default_sz(hive, &subkey) {
                let trimmed = value.trim().trim_matches('"').trim();
                if trimmed.is_empty() {
                    continue;
                }
                let path = PathBuf::from(trimmed);
                if path.is_file() {
                    return Some(path);
                }
            }
        }
        None
    }

    /// 读取可执行文件的版本资源（VS_FIXEDFILEINFO），不执行该文件。
    pub(super) fn file_version(path: &Path) -> Option<String> {
        let name = wide(&path.to_string_lossy());
        let mut handle = 0u32;
        let size = unsafe { GetFileVersionInfoSizeW(name.as_ptr(), &mut handle) };
        if size == 0 || size > 1_048_576 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if unsafe { GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast()) } == 0 {
            return None;
        }
        let root_block = [b'\\' as u16, 0];
        let mut pointer: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut length = 0u32;
        if unsafe {
            VerQueryValueW(
                data.as_ptr().cast(),
                root_block.as_ptr(),
                &mut pointer,
                &mut length,
            )
        } == 0
        {
            return None;
        }
        if pointer.is_null() || (length as usize) < 52 {
            return None;
        }
        let mut fixed = [0u32; 13];
        unsafe {
            std::ptr::copy_nonoverlapping(
                pointer as *const u8,
                fixed.as_mut_ptr() as *mut u8,
                std::mem::size_of::<[u32; 13]>(),
            );
        }
        if fixed[0] != 0xFEEF04BD {
            return None;
        }
        let ms = fixed[2];
        let ls = fixed[3];
        let parts = [ms >> 16, ms & 0xffff, ls >> 16, ls & 0xffff];
        let mut end = 4;
        while end > 3 && parts[end - 1] == 0 {
            end -= 1;
        }
        if parts[..end].iter().all(|&part| part == 0) {
            return None;
        }
        Some(
            parts[..end]
                .iter()
                .map(|part| part.to_string())
                .collect::<Vec<_>>()
                .join("."),
        )
    }
}

#[cfg(windows)]
fn app_path_candidate(exe: &str) -> Option<PathBuf> {
    win::app_path_candidate(exe)
}

#[cfg(not(windows))]
fn app_path_candidate(_exe: &str) -> Option<PathBuf> {
    None
}

#[cfg(windows)]
fn file_version(path: &Path) -> Option<String> {
    win::file_version(path)
}

#[cfg(not(windows))]
fn file_version(_path: &Path) -> Option<String> {
    None
}

fn python_candidates(base: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(base) else {
        return out;
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.is_dir()
                && path
                    .file_name()
                    .map(|name| {
                        name.to_string_lossy()
                            .to_ascii_lowercase()
                            .starts_with("python")
                    })
                    .unwrap_or(false)
        })
        .collect();
    dirs.sort();
    for dir in dirs {
        let exe = dir.join("python.exe");
        if exe.is_file() {
            out.push(exe);
        }
    }
    out
}

fn fixed_candidates(name: &str, exe: &str) -> Vec<PathBuf> {
    let program_files = env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_x86 = env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    let local_app_data = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let user_profile = env::var_os("USERPROFILE").map(PathBuf::from);
    let mut out = Vec::new();
    let mut push_if_file = |path: PathBuf| {
        if path.is_file() {
            out.push(path);
        }
    };
    match name {
        "git" => {
            for base in [&program_files, &program_files_x86].into_iter().flatten() {
                push_if_file(base.join("Git").join("cmd").join(exe));
            }
            if let Some(base) = &local_app_data {
                push_if_file(base.join("Programs").join("Git").join("cmd").join(exe));
            }
        }
        "node" => {
            for base in [&program_files, &program_files_x86].into_iter().flatten() {
                push_if_file(base.join("nodejs").join(exe));
            }
        }
        "python" => {
            if let Some(base) = &local_app_data {
                out.extend(python_candidates(&base.join("Programs").join("Python")));
            }
            for base in [&program_files, &program_files_x86].into_iter().flatten() {
                out.extend(python_candidates(base));
            }
        }
        "go" => {
            if let Some(base) = &program_files {
                push_if_file(base.join("Go").join("bin").join(exe));
            }
        }
        "rust" => {
            if let Some(base) = &user_profile {
                push_if_file(base.join(".cargo").join("bin").join(exe));
            }
        }
        _ => {}
    }
    out
}

/// 扫描 PATH 定位可执行文件，仅检查文件存在性，不执行；跳过工作区目录与相对路径。
fn path_candidates(exe: &str, root: &Path) -> (Vec<PathBuf>, bool) {
    let Some(path) = env::var_os("PATH") else {
        return (Vec::new(), false);
    };
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let mut found = Vec::new();
    for dir in env::split_paths(&path) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        let canonical = dir.canonicalize().unwrap_or_else(|_| dir.clone());
        if is_within_workspace(&canonical, &root) {
            continue;
        }
        let candidate = canonical.join(exe);
        if candidate.is_file() {
            found.push(candidate);
        }
    }
    (found, true)
}

fn detect_runtime(name: &str, root: &Path) -> RuntimeInfo {
    let exe = match name {
        "git" => "git.exe",
        "node" => "node.exe",
        "python" => "python.exe",
        "go" => "go.exe",
        "rust" => "rustc.exe",
        _ => {
            return RuntimeInfo {
                available: None,
                version: None,
            }
        }
    };
    let mut candidates = Vec::new();
    if let Some(candidate) = app_path_candidate(exe) {
        candidates.push(candidate);
    }
    candidates.extend(fixed_candidates(name, exe));
    let (path_found, path_determinable) = path_candidates(exe, root);
    candidates.extend(path_found);
    let mut found = false;
    for candidate in candidates {
        if !candidate.is_file() {
            continue;
        }
        found = true;
        // rustup 的 rustc.exe 代理文件的版本资源属于 rustup，不能当作 rustc 版本。
        if name == "rust" {
            continue;
        }
        if let Some(version) = file_version(&candidate) {
            return RuntimeInfo {
                available: Some(true),
                version: Some(version),
            };
        }
    }
    if found {
        RuntimeInfo {
            available: Some(true),
            version: None,
        }
    } else if path_determinable {
        RuntimeInfo {
            available: Some(false),
            version: None,
        }
    } else {
        RuntimeInfo {
            available: None,
            version: None,
        }
    }
}

// ---------- 参数解析与工具执行 ----------

fn parse_sections(args: &Value) -> Result<Vec<String>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get("sections") {
        None => Ok(vec!["os".to_owned(), "shells".to_owned()]),
        Some(Value::Array(items)) => {
            if items.is_empty() {
                return Err("参数 sections 至少选择一项".into());
            }
            let mut out: Vec<String> = Vec::with_capacity(items.len());
            for item in items {
                let text = item
                    .as_str()
                    .ok_or("参数 sections 的元素必须为字符串")?;
                if !SECTIONS.contains(&text) {
                    return Err(format!("未知的 sections 项：{text}"));
                }
                if out.iter().any(|existing| existing == text) {
                    return Err(format!("参数 sections 包含重复项：{text}"));
                }
                out.push(text.to_owned());
            }
            Ok(out)
        }
        Some(_) => Err("参数 sections 必须为字符串数组".into()),
    }
}

fn parse_runtimes(args: &Value) -> Result<Option<Vec<String>>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get("runtimes") {
        None => Ok(None),
        Some(Value::Array(items)) => {
            if items.is_empty() {
                return Err("参数 runtimes 至少选择一项".into());
            }
            let mut out: Vec<String> = Vec::with_capacity(items.len());
            for item in items {
                let text = item
                    .as_str()
                    .ok_or("参数 runtimes 的元素必须为字符串")?;
                if !RUNTIMES.contains(&text) {
                    return Err(format!("未知的 runtimes 项：{text}"));
                }
                if out.iter().any(|existing| existing == text) {
                    return Err(format!("参数 runtimes 包含重复项：{text}"));
                }
                out.push(text.to_owned());
            }
            Ok(Some(out))
        }
        Some(_) => Err("参数 runtimes 必须为字符串数组".into()),
    }
}

fn get_environment_tool(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    files::reject_unknown(args, &["sections", "runtimes"])?;
    let mut sections = parse_sections(args)?;
    let runtime_filter = parse_runtimes(args)?;
    if runtime_filter.is_some() && !sections.iter().any(|section| section == "runtimes") {
        sections.push("runtimes".to_owned());
    }
    let mut result = serde_json::Map::new();
    for section in sections {
        match section.as_str() {
            "os" => {
                result.insert("os".to_owned(), os_info());
            }
            "shells" => {
                result.insert("shells".to_owned(), json!(available_shells()));
            }
            "runtimes" => {
                let names: Vec<&str> = match &runtime_filter {
                    Some(list) => list.iter().map(String::as_str).collect(),
                    None => RUNTIMES.to_vec(),
                };
                let mut map = serde_json::Map::new();
                for name in names {
                    let info = detect_runtime(name, c.root);
                    map.insert(
                        name.to_owned(),
                        json!({
                            "available": info.available,
                            "version": info.version,
                        }),
                    );
                }
                result.insert("runtimes".to_owned(), Value::Object(map));
            }
            _ => {}
        }
    }
    Ok(Value::Object(result))
}

// ---------- 工具注册定义 ----------

fn object_schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

pub fn tools() -> Vec<Tool> {
    vec![Tool {
        name: "get_environment",
        description: "查询系统名称、版本、架构、可用 Shell 类型与受支持运行时的白名单环境信息",
        parameters: object_schema(
            json!({
                "sections": {
                    "type": "array",
                    "description": "要返回的分区，默认 os 与 shells；可选 runtimes",
                    "items": {
                        "type": "string",
                        "enum": SECTIONS
                    },
                    "minItems": 1,
                    "uniqueItems": true
                },
                "runtimes": {
                    "type": "array",
                    "description": "要探测的运行时白名单，仅接受固定枚举",
                    "items": {
                        "type": "string",
                        "enum": RUNTIMES
                    },
                    "minItems": 1,
                    "uniqueItems": true
                }
            }),
            &[],
        ),
        risk: Risk::Read,
        execution: "desktop",
        revision: "1",
        supported_modes: ALL_MODES,
        path_rule: PathRule::None,
        execute: get_environment_tool,
    }]
}
