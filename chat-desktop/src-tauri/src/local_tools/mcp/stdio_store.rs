//! 本机 stdio 可执行程序托管目录（`app_config_dir()/stdio/`）。
//!
//! 仅允许通过受控命令导入、列出与删除托管副本；绝不触碰用户原始文件。
//! 重名冲突时返回 `status: "conflict"` 及建议文件名，由前端提示用户选择覆盖或重命名。

use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use tauri::Manager;

const ALLOWED_EXTS: &[&str] = &["exe", "cmd", "bat", "ps1", "com", "bin", "sh"];

#[derive(Debug, Clone, Serialize)]
pub struct StdioBinaryInfo {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportStdioResult {
    /// `"imported"` 或 `"conflict"`
    pub status: String,
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub suggested_name: String,
}

pub fn stdio_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(super::super::err)?
        .join("stdio"))
}

fn validate_file_name(name: &str) -> Result<String, String> {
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
    if cfg!(windows) {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_EXTS.contains(&ext.as_str()) {
            return Err(format!(
                "不支持的可执行文件后缀，仅允许：{}",
                ALLOWED_EXTS.join(" / ")
            ));
        }
    } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if !ALLOWED_EXTS.contains(&lower.as_str()) {
            return Err(format!(
                "不支持的可执行文件后缀，仅允许：{}",
                ALLOWED_EXTS.join(" / ")
            ));
        }
    }
    Ok(trimmed.to_string())
}

fn suggest_unique_name(dir: &Path, desired: &str) -> String {
    let p = Path::new(desired);
    let stem = p
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("mcp-server");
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

fn canonical_within_dir(dir: &Path, target: &Path) -> Result<PathBuf, String> {
    if !dir.exists() {
        return Err("托管目录不存在".into());
    }
    let dir_canon = fs::canonicalize(dir).map_err(super::super::err)?;
    let target_canon = fs::canonicalize(target).map_err(|_| "托管文件不存在或已被移除".to_string())?;
    if !target_canon.starts_with(&dir_canon) || target_canon == dir_canon {
        return Err("拒绝操作托管目录以外的文件".into());
    }
    Ok(target_canon)
}

#[tauri::command]
pub async fn mcp_list_stdio_binaries(app: tauri::AppHandle) -> Result<Vec<StdioBinaryInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = stdio_dir(&app)?;
        if !dir.try_exists().map_err(super::super::err)? {
            return Ok(Vec::new());
        }
        let mut items = Vec::new();
        for entry in fs::read_dir(&dir).map_err(super::super::err)? {
            let entry = entry.map_err(super::super::err)?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(super::super::err)?;
            if !meta.is_file() || super::super::link(&meta) {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy().to_string();
            items.push(StdioBinaryInfo {
                path: path.to_string_lossy().to_string(),
                file_name,
                size_bytes: meta.len(),
            });
        }
        items.sort_by(|a, b| a.file_name.to_lowercase().cmp(&b.file_name.to_lowercase()));
        Ok(items)
    })
    .await
    .map_err(super::super::err)?
}

#[tauri::command]
pub async fn mcp_import_stdio_binary(
    app: tauri::AppHandle,
    source_path: String,
    conflict: Option<String>,
    target_name: Option<String>,
) -> Result<ImportStdioResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(source_path.trim());
        if !src.is_absolute() {
            return Err("请选择本地绝对路径的可执行程序".into());
        }
        let src_meta = fs::symlink_metadata(&src)
            .map_err(|_| "所选文件不存在或无法访问".to_string())?;
        if !src_meta.is_file() || super::super::link(&src_meta) {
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

        let dir = stdio_dir(&app)?;
        fs::create_dir_all(&dir).map_err(super::super::err)?;
        let dest = dir.join(&file_name);

        let mode = conflict.as_deref().unwrap_or("ask").trim().to_lowercase();
        let exists = dest.try_exists().map_err(super::super::err)?;
        if exists && mode != "overwrite" {
            return Ok(ImportStdioResult {
                status: "conflict".into(),
                path: dest.to_string_lossy().to_string(),
                file_name: file_name.clone(),
                size_bytes: src_meta.len(),
                suggested_name: suggest_unique_name(&dir, &file_name),
            });
        }

        // 若目标与源是同一个文件，直接返回成功，避免自拷贝截断
        if exists {
            if let (Ok(sc), Ok(dc)) = (fs::canonicalize(&src), fs::canonicalize(&dest)) {
                if sc == dc {
                    return Ok(ImportStdioResult {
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
                format!("覆盖失败（该程序可能正在运行，请先停止对应 MCP 服务或改选重命名）：{e}")
            } else {
                format!("导入可执行程序失败：{e}")
            }
        })?;
        let dest_meta = fs::metadata(&dest).map_err(super::super::err)?;
        Ok(ImportStdioResult {
            status: "imported".into(),
            path: dest.to_string_lossy().to_string(),
            file_name,
            size_bytes: dest_meta.len(),
            suggested_name: String::new(),
        })
    })
    .await
    .map_err(super::super::err)?
}

#[tauri::command]
pub async fn mcp_delete_stdio_binary(
    app: tauri::AppHandle,
    target_path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = stdio_dir(&app)?;
        let raw = PathBuf::from(target_path.trim());
        if !raw.try_exists().map_err(super::super::err)? {
            return Ok(());
        }
        let target_canon = canonical_within_dir(&dir, &raw)?;
        let meta = fs::symlink_metadata(&target_canon).map_err(super::super::err)?;
        if !meta.is_file() {
            return Err("只能删除托管目录中的文件".into());
        }
        fs::remove_file(&target_canon).map_err(|e| {
            format!("删除失败（该程序可能正在运行，请先停止对应 MCP 服务）：{e}")
        })?;
        Ok(())
    })
    .await
    .map_err(super::super::err)?
}
