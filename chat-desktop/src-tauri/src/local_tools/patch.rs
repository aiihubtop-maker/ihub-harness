//! apply_patch：一次调用精确修改多个 UTF-8 文本文件（unified diff 修改与新增）。

use super::mutations::{
    check_event_size, check_regular_file, content_version, decode_text, encode_text,
    ensure_data_size, logical_lines, read_bytes_limited, reserve, resolve_create, resolve_existing,
    validate_normal_component_public as validate_component, ActiveOp, NewlineStyle, Out,
    Reservation, ToolFailure, MAX_EVENT_BYTES,
};
use super::registry::Context;
use super::*;
use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(test)]
use std::cell::RefCell;

const MAX_PATCH_BYTES: usize = 40 * 1024;
const MAX_PATCH_FILES: usize = 20;

fn ensure_only_keys(args: &Value) -> Result<()> {
    let obj = args.as_object().ok_or("参数必须是 JSON 对象")?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "patch" | "base_dir" | "dry_run") {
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

fn opt_str<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn opt_bool(args: &Value, key: &str, default: bool) -> Result<bool> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("参数 {key} 必须是布尔值")),
    }
}

fn validate_args(args: &Value) -> Result<()> {
    ensure_only_keys(args)?;
    let patch = req_str(args, "patch")?;
    if patch.is_empty() {
        return Err("patch 不能为空".into());
    }
    if patch.len() > MAX_PATCH_BYTES {
        return Err(format!(
            "补丁 {} 字节超过 {MAX_PATCH_BYTES} 字节建议上限，请拆分修改",
            patch.len()
        ));
    }
    if let Some(base_dir) = opt_str(args, "base_dir")? {
        if base_dir.is_empty() {
            return Err("base_dir 不能为空".into());
        }
    }
    opt_bool(args, "dry_run", false)?;
    let event_size = serde_json::to_vec(args).map_err(err)?.len();
    if event_size > MAX_EVENT_BYTES {
        return Err(format!(
            "事件体积 {event_size} 字节超过 {MAX_EVENT_BYTES} 字节上限，请拆分补丁后重试"
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 解析 unified diff
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Modify,
    Add,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Self::Modify => "modify",
            Self::Add => "add",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LineKind {
    Context,
    Add,
    Remove,
}

#[derive(Clone)]
struct RawLine {
    kind: LineKind,
    text: String,
    no_newline: bool,
}

#[derive(Clone)]
struct RawHunk {
    old_start: usize,
    old_count: usize,
    new_start: usize,
    new_count: usize,
    header_line: usize,
    lines: Vec<RawLine>,
}

struct RawFilePatch {
    path: String,
    action: Action,
    hunks: Vec<RawHunk>,
}

fn strip_a_prefix(name: &str) -> &str {
    name.strip_prefix("a/").unwrap_or(name)
}

fn strip_b_prefix(name: &str) -> &str {
    name.strip_prefix("b/").unwrap_or(name)
}

fn normalize_patch_path(raw: &str) -> Result<String> {
    if raw.is_empty() {
        return Err("补丁文件名为空".into());
    }
    if raw.starts_with('/') || raw.starts_with('\\') || raw.contains('\\') {
        return Err(format!("补丁文件名只能是相对路径且使用 / 分隔：{raw}"));
    }
    if raw.contains(':') || raw.contains('\0') {
        return Err(format!("补丁文件名包含非法字符：{raw}"));
    }
    let mut parts = Vec::new();
    for part in raw.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(format!("补丁文件名禁止空分量或路径穿越：{raw}"));
        }
        validate_component(part)?;
        parts.push(part);
    }
    Ok(parts.join("/"))
}

fn parse_range(spec: &str, sign: char) -> Result<(usize, usize)> {
    let body = spec
        .strip_prefix(sign)
        .ok_or_else(|| format!("补丁块范围格式错误：{spec}"))?;
    let mut pieces = body.split(',');
    let start_text = pieces.next().unwrap_or("");
    let count_text = pieces.next();
    if pieces.next().is_some() || start_text.is_empty() {
        return Err(format!("补丁块范围格式错误：{spec}"));
    }
    if !start_text.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("补丁块行号格式错误：{spec}"));
    }
    let start: usize = start_text
        .parse()
        .map_err(|_| format!("补丁块行号无效：{spec}"))?;
    let count = match count_text {
        Some(text) => {
            if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
                return Err(format!("补丁块行数格式错误：{spec}"));
            }
            text.parse()
                .map_err(|_| format!("补丁块行数无效：{spec}"))?
        }
        None => 1,
    };
    if start == 0 && count > 0 {
        return Err(format!("补丁块起始行号无效：{spec}"));
    }
    Ok((start, count))
}

fn parse_hunk_header(line: &str) -> Result<(usize, usize, usize, usize)> {
    let rest = line
        .strip_prefix("@@ ")
        .ok_or_else(|| "补丁块头格式错误".to_string())?;
    let end = rest
        .find(" @@")
        .ok_or_else(|| "补丁块头缺少结束标记".to_string())?;
    let spec = rest[..end].trim();
    let mut parts = spec.split_whitespace();
    let old_part = parts.next().ok_or("补丁块头缺少旧范围")?;
    let new_part = parts.next().ok_or("补丁块头缺少新范围")?;
    if parts.next().is_some() {
        return Err("补丁块头范围过多".into());
    }
    let (old_start, old_count) = parse_range(old_part, '-')?;
    let (new_start, new_count) = parse_range(new_part, '+')?;
    if old_count == 0 && new_count == 0 {
        return Err("补丁块新旧行数均为 0".into());
    }
    Ok((old_start, old_count, new_start, new_count))
}

fn parse_header_path(line: &str, prefix: &str) -> Result<(bool, String)> {
    let rest = line
        .strip_prefix(prefix)
        .ok_or_else(|| format!("文件头格式错误：{line}"))?;
    let name = rest.split('\t').next().unwrap_or("").trim_end();
    if name.is_empty() {
        return Err(format!("文件头缺少文件名：{line}"));
    }
    if name == "/dev/null" {
        return Ok((true, name.to_owned()));
    }
    Ok((false, name.to_owned()))
}

fn parse_patch(patch: &str) -> Result<Vec<RawFilePatch>> {
    if patch.contains('\0') {
        return Err("拒绝包含 NUL 字符的补丁".into());
    }
    let mut raw: Vec<&str> = patch.split('\n').collect();
    if patch.ends_with('\n') && raw.last() == Some(&"") {
        raw.pop();
    }
    let lines: Vec<(usize, String)> = raw
        .iter()
        .enumerate()
        .map(|(index, line)| {
            (
                index + 1,
                line.strip_suffix('\r').unwrap_or(line).to_owned(),
            )
        })
        .collect();
    if lines.is_empty() {
        return Err("补丁为空".into());
    }
    let mut files: Vec<RawFilePatch> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let (line_no, text) = &lines[i];
        if text.trim().is_empty() {
            i += 1;
            continue;
        }
        if text.starts_with("diff --git ") {
            i += 1;
            continue;
        }
        if text.starts_with("index ") {
            i += 1;
            continue;
        }
        if let Some(mode) = text.strip_prefix("new file mode ") {
            if mode.trim() != "100644" {
                return Err(format!(
                    "拒绝权限变更或非普通文件模式（第 {line_no} 行）：{mode}"
                ));
            }
            i += 1;
            continue;
        }
        if text.starts_with("old mode ") || text.starts_with("new mode ") {
            return Err(format!("拒绝权限变更（第 {line_no} 行）"));
        }
        if text.starts_with("deleted file mode ") {
            return Err(format!(
                "首版不支持删除文件（第 {line_no} 行），请使用 delete_file"
            ));
        }
        if text.starts_with("rename from ")
            || text.starts_with("rename to ")
            || text.starts_with("copy from ")
            || text.starts_with("copy to ")
            || text.starts_with("similarity index ")
            || text.starts_with("dissimilarity index ")
        {
            return Err(format!(
                "首版不支持重命名或复制文件（第 {line_no} 行），请使用 move_file"
            ));
        }
        if text.starts_with("GIT binary patch")
            || text.starts_with("Binary files ")
            || text.starts_with("literal ")
            || text.starts_with("delta ")
        {
            return Err(format!("拒绝二进制补丁（第 {line_no} 行）"));
        }
        if !text.starts_with("--- ") {
            return Err(format!(
                "补丁格式错误（第 {line_no} 行）：期望文件头 --- 或修改块"
            ));
        }
        let (old_null, old_name_raw) = parse_header_path(text, "--- ")?;
        i += 1;
        if i >= lines.len() {
            return Err(format!("补丁格式错误（第 {line_no} 行）：缺少 +++ 文件头"));
        }
        let (plus_line_no, plus_text) = &lines[i];
        if !plus_text.starts_with("+++ ") {
            return Err(format!(
                "补丁格式错误（第 {plus_line_no} 行）：期望 +++ 文件头"
            ));
        }
        let (new_null, new_name_raw) = parse_header_path(plus_text, "+++ ")?;
        i += 1;
        if new_null {
            return Err(format!(
                "首版不支持删除文件（第 {plus_line_no} 行），请使用 delete_file"
            ));
        }
        if old_null {
            if new_name_raw == "/dev/null" {
                return Err("文件头无效：新旧文件名均为 /dev/null".into());
            }
        }
        let rel_new = normalize_patch_path(strip_b_prefix(&new_name_raw))?;
        let action = if old_null {
            Action::Add
        } else {
            let rel_old = normalize_patch_path(strip_a_prefix(&old_name_raw))?;
            if rel_old != rel_new {
                if rel_old.eq_ignore_ascii_case(&rel_new) {
                    return Err(format!(
                        "补丁不支持文件名大小写重命名（{rel_old} → {rel_new}）"
                    ));
                }
                return Err(format!(
                    "首版不支持重命名文件（{rel_old} → {rel_new}），请使用 move_file"
                ));
            }
            Action::Modify
        };
        let mut hunks: Vec<RawHunk> = Vec::new();
        loop {
            if i >= lines.len() {
                break;
            }
            let (hunk_line_no, hunk_text) = &lines[i];
            if hunk_text.trim().is_empty() {
                i += 1;
                if i < lines.len() && !lines[i].1.starts_with("@@") {
                    break;
                }
                continue;
            }
            if hunk_text.starts_with("diff --git ") || hunk_text.starts_with("--- ") {
                break;
            }
            if hunk_text.starts_with("old mode ") || hunk_text.starts_with("new mode ") {
                return Err(format!(
                    "拒绝权限变更（{rel_new} 第 {hunk_line_no} 行）"
                ));
            }
            if hunk_text.starts_with("new file mode ")
                || hunk_text.starts_with("deleted file mode ")
            {
                return Err(format!(
                    "补丁格式错误（{rel_new} 第 {hunk_line_no} 行）：文件模式头必须位于文件头之前"
                ));
            }
            if hunk_text.starts_with("rename from ")
                || hunk_text.starts_with("rename to ")
                || hunk_text.starts_with("copy from ")
                || hunk_text.starts_with("copy to ")
            {
                return Err(format!(
                    "首版不支持重命名或复制文件（{rel_new} 第 {hunk_line_no} 行），请使用 move_file"
                ));
            }
            if hunk_text.starts_with("GIT binary patch")
                || hunk_text.starts_with("Binary files ")
            {
                return Err(format!("拒绝二进制补丁（{rel_new} 第 {hunk_line_no} 行）"));
            }
            if !hunk_text.starts_with("@@") {
                return Err(format!(
                    "补丁格式错误（{rel_new} 第 {hunk_line_no} 行）：期望修改块 @@"
                ));
            }
            let (old_start, old_count, new_start, new_count) = parse_hunk_header(hunk_text)
                .map_err(|e| format!("{rel_new} 第 {} 块：{e}", hunks.len() + 1))?;
            let header_line = *hunk_line_no;
            i += 1;
            let mut old_remaining = old_count;
            let mut new_remaining = new_count;
            let mut hunk_lines: Vec<RawLine> = Vec::new();
            while old_remaining > 0 || new_remaining > 0 {
                if i >= lines.len() {
                    return Err(format!(
                        "补丁格式错误（{rel_new} 第 {} 块）：修改块未按声明行数结束",
                        hunks.len() + 1
                    ));
                }
                let (content_line_no, content_text) = &lines[i];
                if content_text.starts_with('\\') {
                    let trimmed = content_text.trim();
                    if trimmed != r"\ No newline at end of file" {
                        return Err(format!(
                            "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：无法识别的反斜杠标记",
                            hunks.len() + 1
                        ));
                    }
                    let Some(last) = hunk_lines.last_mut() else {
                        return Err(format!(
                            "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：换行标记前缺少内容行",
                            hunks.len() + 1
                        ));
                    };
                    if last.no_newline {
                        return Err(format!(
                            "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：重复的换行标记",
                            hunks.len() + 1
                        ));
                    }
                    last.no_newline = true;
                    i += 1;
                    continue;
                }
                if content_text.is_empty() {
                    if old_remaining == 0 || new_remaining == 0 {
                        return Err(format!(
                            "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：空行超出声明行数",
                            hunks.len() + 1
                        ));
                    }
                    hunk_lines.push(RawLine {
                        kind: LineKind::Context,
                        text: String::new(),
                        no_newline: false,
                    });
                    old_remaining -= 1;
                    new_remaining -= 1;
                    i += 1;
                    continue;
                }
                let first = content_text.chars().next().unwrap();
                let rest = &content_text[first.len_utf8()..];
                match first {
                    ' ' => {
                        if old_remaining == 0 || new_remaining == 0 {
                            return Err(format!(
                                "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：上下文行超出声明行数",
                                hunks.len() + 1
                            ));
                        }
                        hunk_lines.push(RawLine {
                            kind: LineKind::Context,
                            text: rest.to_owned(),
                            no_newline: false,
                        });
                        old_remaining -= 1;
                        new_remaining -= 1;
                    }
                    '+' => {
                        if new_remaining == 0 {
                            return Err(format!(
                                "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：新增行超出声明行数",
                                hunks.len() + 1
                            ));
                        }
                        hunk_lines.push(RawLine {
                            kind: LineKind::Add,
                            text: rest.to_owned(),
                            no_newline: false,
                        });
                        new_remaining -= 1;
                    }
                    '-' => {
                        if old_remaining == 0 {
                            return Err(format!(
                                "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：删除行超出声明行数",
                                hunks.len() + 1
                            ));
                        }
                        hunk_lines.push(RawLine {
                            kind: LineKind::Remove,
                            text: rest.to_owned(),
                            no_newline: false,
                        });
                        old_remaining -= 1;
                    }
                    _ => {
                        return Err(format!(
                            "补丁格式错误（{rel_new} 第 {} 块，第 {content_line_no} 行）：无效行前缀",
                            hunks.len() + 1
                        ));
                    }
                }
                i += 1;
            }
            // 声明行数满足后可能紧跟换行标记。
            while i < lines.len() && lines[i].1.starts_with('\\') {
                let (marker_line_no, marker_text) = &lines[i];
                let trimmed = marker_text.trim();
                if trimmed != r"\ No newline at end of file" {
                    return Err(format!(
                        "补丁格式错误（{rel_new} 第 {} 块，第 {marker_line_no} 行）：无法识别的反斜杠标记",
                        hunks.len() + 1
                    ));
                }
                let Some(last) = hunk_lines.last_mut() else {
                    return Err(format!(
                        "补丁格式错误（{rel_new} 第 {} 块，第 {marker_line_no} 行）：换行标记前缺少内容行",
                        hunks.len() + 1
                    ));
                };
                if last.no_newline {
                    return Err(format!(
                        "补丁格式错误（{rel_new} 第 {} 块，第 {marker_line_no} 行）：重复的换行标记",
                        hunks.len() + 1
                    ));
                }
                last.no_newline = true;
                i += 1;
            }
            hunks.push(RawHunk {
                old_start,
                old_count,
                new_start,
                new_count,
                header_line,
                lines: hunk_lines,
            });
        }
        if hunks.is_empty() {
            return Err(format!("补丁格式错误（{rel_new}）：缺少修改块"));
        }
        files.push(RawFilePatch {
            path: rel_new,
            action,
            hunks,
        });
        if files.len() > MAX_PATCH_FILES {
            return Err(format!("补丁最多包含 {MAX_PATCH_FILES} 个文件"));
        }
    }
    if files.is_empty() {
        return Err("补丁中没有可应用的文件修改块".into());
    }
    Ok(files)
}

// ---------------------------------------------------------------------------
// 预检规划
// ---------------------------------------------------------------------------

struct Conflict {
    path: String,
    block: usize,
    line: Option<usize>,
    patch_line: Option<usize>,
    reason: String,
}

impl Conflict {
    fn to_json(&self) -> Value {
        json!({
            "path": self.path,
            "block": self.block,
            "line": self.line,
            "patch_line": self.patch_line,
            "reason": self.reason,
        })
    }

    fn describe(&self) -> String {
        let mut location = format!("{} 第 {} 块", self.path, self.block);
        if let Some(line) = self.line {
            location.push_str(&format!("（文件第 {line} 行）"));
        }
        if let Some(patch_line) = self.patch_line {
            location.push_str(&format!("（补丁第 {patch_line} 行）"));
        }
        format!("{location}：{}", self.reason)
    }
}

struct FilePlan {
    rel_path: String,
    target: PathBuf,
    action: Action,
    added: usize,
    removed: usize,
    hunks: usize,
    old_bytes: Option<Vec<u8>>,
    old_version: Option<String>,
    new_bytes: Vec<u8>,
    new_version: String,
    backup_path: Option<PathBuf>,
}

impl FilePlan {
    fn to_json(&self) -> Value {
        json!({
            "path": self.rel_path,
            "action": self.action.as_str(),
            "added": self.added,
            "removed": self.removed,
            "hunks": self.hunks,
            "bytes_before": self.old_bytes.as_ref().map(|bytes| bytes.len()),
            "bytes_after": self.new_bytes.len(),
            "version_before": self.old_version,
            "version_after": self.new_version,
        })
    }
}

fn validate_new_file_hunks(path: &str, hunks: &[RawHunk], conflicts: &mut Vec<Conflict>) {
    if hunks.len() != 1 {
        conflicts.push(Conflict {
            path: path.to_owned(),
            block: 2,
            line: None,
            patch_line: hunks.get(1).map(|h| h.header_line),
            reason: "新增文件只支持单个修改块".into(),
        });
    }
    for (index, hunk) in hunks.iter().enumerate() {
        let block = index + 1;
        if hunk.old_count != 0 || hunk.old_start != 0 {
            conflicts.push(Conflict {
                path: path.to_owned(),
                block,
                line: None,
                patch_line: Some(hunk.header_line),
                reason: "新增文件的旧文件范围必须为 -0,0".into(),
            });
        }
        if hunk.new_count == 0 {
            conflicts.push(Conflict {
                path: path.to_owned(),
                block,
                line: None,
                patch_line: Some(hunk.header_line),
                reason: "新增文件块不能为空".into(),
            });
        }
        if let Some(line) = hunk
            .lines
            .iter()
            .find(|line| line.kind != LineKind::Add)
        {
            let _ = line;
            conflicts.push(Conflict {
                path: path.to_owned(),
                block,
                line: None,
                patch_line: Some(hunk.header_line),
                reason: "新增文件块只能包含新增行".into(),
            });
            break;
        }
    }
}

fn expected_new_start(old_start: usize, old_count: usize, new_count: usize, delta: isize) -> isize {
    let base = old_start as isize + delta;
    if old_count == 0 {
        base + 1
    } else if new_count == 0 {
        base - 1
    } else {
        base
    }
}

struct OutLine {
    text: String,
    origin: OutOrigin,
}

enum OutOrigin {
    Original(usize),
    Context { orig_index: usize, no_newline: bool },
    Added { no_newline: bool },
}

fn plan_modify(
    full: bool,
    base_dir: &Path,
    raw: &RawFilePatch,
    conflicts: &mut Vec<Conflict>,
) -> Result<Option<FilePlan>> {
    let target = match resolve_create(base_dir, &raw.path, full) {
        Ok(path) => path,
        Err(error) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("路径不可用：{error}"),
            });
            return Ok(None);
        }
    };
    if sensitive(&target) {
        conflicts.push(Conflict {
            path: raw.path.clone(),
            block: 1,
            line: None,
            patch_line: None,
            reason: "拒绝访问敏感路径".into(),
        });
        return Ok(None);
    }
    let meta = match fs::symlink_metadata(&target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: Some(raw.hunks[0].header_line),
                reason: "修改目标不存在".into(),
            });
            return Ok(None);
        }
        Err(e) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("无法读取目标状态：{e}"),
            });
            return Ok(None);
        }
    };
    if link(&meta) {
        conflicts.push(Conflict {
            path: raw.path.clone(),
            block: 1,
            line: None,
            patch_line: None,
            reason: "禁止链接和重解析点".into(),
        });
        return Ok(None);
    }
    if !meta.is_file() {
        conflicts.push(Conflict {
            path: raw.path.clone(),
            block: 1,
            line: None,
            patch_line: None,
            reason: "修改目标不是普通文件".into(),
        });
        return Ok(None);
    }
    let old_bytes = match read_bytes_limited(&target) {
        Ok(bytes) => bytes,
        Err(error) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("无法读取原文件：{error}"),
            });
            return Ok(None);
        }
    };
    let old_data = match decode_text(old_bytes.clone()) {
        Ok(data) => data,
        Err(error) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("原文件编码不支持：{error}"),
            });
            return Ok(None);
        }
    };
    let lines = logical_lines(&old_data.lf);
    let mut file_conflicts: Vec<Conflict> = Vec::new();
    let mut prev_range: Option<(usize, usize)> = None;
    let mut delta: isize = 0;
    for (index, hunk) in raw.hunks.iter().enumerate() {
        let block = index + 1;
        let mut push = |line: Option<usize>, reason: String| {
            file_conflicts.push(Conflict {
                path: raw.path.clone(),
                block,
                line,
                patch_line: Some(hunk.header_line),
                reason,
            });
        };
        if hunk.old_count == 0 {
            if hunk.old_start > lines.len() {
                push(
                    Some(hunk.old_start),
                    format!(
                        "行号越界：旧文件共 {} 行，无法在 {} 行后插入",
                        lines.len(),
                        hunk.old_start
                    ),
                );
            }
        } else if hunk.old_start == 0 || hunk.old_start + hunk.old_count - 1 > lines.len() {
            push(
                Some(hunk.old_start),
                format!(
                    "行号越界：旧文件共 {} 行，块范围 {}+{}",
                    lines.len(),
                    hunk.old_start,
                    hunk.old_count
                ),
            );
        }
        let expected = expected_new_start(hunk.old_start, hunk.old_count, hunk.new_count, delta);
        if expected < 0 || expected != hunk.new_start as isize {
            push(
                None,
                format!(
                    "新文件起始行号不一致：块头为 {}，应为 {}",
                    hunk.new_start,
                    expected.max(0)
                ),
            );
        }
        if let Some((prev_start, prev_count)) = prev_range {
            let prev_end = prev_start + prev_count;
            let overlap = if hunk.old_count == 0 {
                hunk.old_start <= prev_end
                    && !(hunk.old_start == prev_end && prev_count > 0)
                    || hunk.old_start == prev_start
            } else {
                hunk.old_start < prev_end
            };
            if overlap {
                push(
                    Some(hunk.old_start),
                    format!(
                        "修改块重叠：上一块范围 {prev_start}+{prev_count}，当前块 {}",
                        hunk.old_start
                    ),
                );
            }
        }
        prev_range = Some((hunk.old_start, hunk.old_count));
        delta += hunk.new_count as isize - hunk.old_count as isize;
        // 精确校验旧文件原文与上下文。
        let mut old_pos = if hunk.old_count == 0 {
            hunk.old_start
        } else {
            hunk.old_start.saturating_sub(1)
        };
        let mut old_seen = 0usize;
        let mut new_seen = 0usize;
        for line in &hunk.lines {
            match line.kind {
                LineKind::Context => {
                    old_seen += 1;
                    new_seen += 1;
                    match lines.get(old_pos) {
                        Some(actual) if *actual == line.text => {}
                        Some(actual) => push(
                            Some(old_pos + 1),
                            format!("上下文不匹配：期望 {:?}，实际 {:?}", line.text, actual),
                        ),
                        None => push(Some(old_pos + 1), "上下文行超出文件末尾".into()),
                    }
                    old_pos += 1;
                }
                LineKind::Remove => {
                    old_seen += 1;
                    match lines.get(old_pos) {
                        Some(actual) if *actual == line.text => {}
                        Some(actual) => push(
                            Some(old_pos + 1),
                            format!("待删除原文不匹配：期望 {:?}，实际 {:?}", line.text, actual),
                        ),
                        None => push(Some(old_pos + 1), "待删除行超出文件末尾".into()),
                    }
                    old_pos += 1;
                }
                LineKind::Add => {
                    new_seen += 1;
                }
            }
        }
        if old_seen != hunk.old_count || new_seen != hunk.new_count {
            push(
                None,
                format!(
                    "块内行数与块头声明不一致：旧 {}≠{}，新 {}≠{}",
                    old_seen, hunk.old_count, new_seen, hunk.new_count
                ),
            );
        }
    }
    if !file_conflicts.is_empty() {
        conflicts.extend(file_conflicts);
        return Ok(None);
    }
    // 应用所有块，保留未修改区域及其它换行/BOM 语义。
    let mut output: Vec<OutLine> = Vec::new();
    let mut cursor = 0usize;
    for hunk in &raw.hunks {
        let start_idx = if hunk.old_count == 0 {
            hunk.old_start
        } else {
            hunk.old_start - 1
        };
        for index in cursor..start_idx.min(lines.len()) {
            output.push(OutLine {
                text: lines[index].to_owned(),
                origin: OutOrigin::Original(index),
            });
        }
        let mut source_index = start_idx;
        for line in &hunk.lines {
            match line.kind {
                LineKind::Context => {
                    output.push(OutLine {
                        text: line.text.clone(),
                        origin: OutOrigin::Context {
                            orig_index: source_index,
                            no_newline: line.no_newline,
                        },
                    });
                    source_index += 1;
                }
                LineKind::Remove => {
                    source_index += 1;
                }
                LineKind::Add => {
                    output.push(OutLine {
                        text: line.text.clone(),
                        origin: OutOrigin::Added {
                            no_newline: line.no_newline,
                        },
                    });
                }
            }
        }
        cursor = start_idx + hunk.old_count;
    }
    for index in cursor..lines.len() {
        output.push(OutLine {
            text: lines[index].to_owned(),
            origin: OutOrigin::Original(index),
        });
    }
    let orig_len = lines.len();
    let trailing = match output.last() {
        None => false,
        Some(line) => match &line.origin {
            OutOrigin::Original(index) => {
                if *index + 1 == orig_len {
                    old_data.trailing_newline
                } else {
                    true
                }
            }
            OutOrigin::Context {
                orig_index,
                no_newline,
            } => {
                if *no_newline {
                    false
                } else if *orig_index + 1 == orig_len {
                    old_data.trailing_newline
                } else {
                    true
                }
            }
            OutOrigin::Added { no_newline } => !*no_newline,
        },
    };
    let mut lf_text = String::new();
    for (index, line) in output.iter().enumerate() {
        if index > 0 {
            lf_text.push('\n');
        }
        lf_text.push_str(&line.text);
    }
    if trailing && !output.is_empty() {
        lf_text.push('\n');
    }
    let new_bytes = encode_text(&lf_text, old_data.style, old_data.bom);
    let added: usize = raw
        .hunks
        .iter()
        .flat_map(|hunk| hunk.lines.iter())
        .filter(|line| line.kind == LineKind::Add)
        .count();
    let removed: usize = raw
        .hunks
        .iter()
        .flat_map(|hunk| hunk.lines.iter())
        .filter(|line| line.kind == LineKind::Remove)
        .count();
    let old_version = content_version(&old_bytes);
    let new_version = content_version(&new_bytes);
    Ok(Some(FilePlan {
        rel_path: raw.path.clone(),
        target,
        action: Action::Modify,
        added,
        removed,
        hunks: raw.hunks.len(),
        old_bytes: Some(old_bytes),
        old_version: Some(old_version),
        new_bytes,
        new_version,
        backup_path: None,
    }))
}

fn plan_add(
    full: bool,
    base_dir: &Path,
    raw: &RawFilePatch,
    conflicts: &mut Vec<Conflict>,
) -> Result<Option<FilePlan>> {
    let mut local_conflicts = Vec::new();
    validate_new_file_hunks(&raw.path, &raw.hunks, &mut local_conflicts);
    if !local_conflicts.is_empty() {
        conflicts.extend(local_conflicts);
        return Ok(None);
    }
    let target = match resolve_create(base_dir, &raw.path, full) {
        Ok(path) => path,
        Err(error) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: Some(raw.hunks[0].header_line),
                reason: format!("路径不可用：{error}"),
            });
            return Ok(None);
        }
    };
    if sensitive(&target) {
        conflicts.push(Conflict {
            path: raw.path.clone(),
            block: 1,
            line: None,
            patch_line: None,
            reason: "拒绝访问敏感路径".into(),
        });
        return Ok(None);
    }
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            let reason = if link(&meta) {
                "禁止链接和重解析点"
            } else {
                "新增目标已存在"
            };
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: Some(raw.hunks[0].header_line),
                reason: reason.into(),
            });
            return Ok(None);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("无法检查目标状态：{e}"),
            });
            return Ok(None);
        }
    }
    let hunk = &raw.hunks[0];
    let added_lines: Vec<&RawLine> = hunk.lines.iter().collect();
    let last_no_newline = added_lines
        .last()
        .map(|line| line.no_newline)
        .unwrap_or(false);
    let mut lf_text = String::new();
    for (index, line) in added_lines.iter().enumerate() {
        if index > 0 {
            lf_text.push('\n');
        }
        lf_text.push_str(&line.text);
    }
    let trailing = !added_lines.is_empty() && !last_no_newline;
    if trailing {
        lf_text.push('\n');
    }
    let new_bytes = encode_text(&lf_text, NewlineStyle::Lf, false);
    let new_version = content_version(&new_bytes);
    Ok(Some(FilePlan {
        rel_path: raw.path.clone(),
        target,
        action: Action::Add,
        added: added_lines.len(),
        removed: 0,
        hunks: 1,
        old_bytes: None,
        old_version: None,
        new_bytes,
        new_version,
        backup_path: None,
    }))
}

fn plan_all(
    root: &Path,
    full: bool,
    base_dir_raw: Option<&str>,
    raw_files: &[RawFilePatch],
) -> Result<(PathBuf, Vec<FilePlan>, Vec<Conflict>)> {
    let base_dir = match base_dir_raw {
        None => root.to_path_buf(),
        Some(raw) => {
            if raw.is_empty() {
                return Err("base_dir 不能为空".into());
            }
            let path = resolve_existing(root, raw, full)
                .map_err(|error| format!("base_dir 不可用：{error}"))?;
            if sensitive(&path) {
                return Err("base_dir 不能是敏感路径".into());
            }
            let meta = fs::symlink_metadata(&path).map_err(err)?;
            if link(&meta) || !meta.is_dir() {
                return Err("base_dir 必须是目录".into());
            }
            path
        }
    };
    let mut conflicts: Vec<Conflict> = Vec::new();
    let mut plans: Vec<FilePlan> = Vec::new();
    let mut seen: HashMap<String, String> = HashMap::new();
    for raw in raw_files {
        let key = raw.path.to_ascii_lowercase();
        if let Some(first) = seen.get(&key) {
            conflicts.push(Conflict {
                path: raw.path.clone(),
                block: 1,
                line: None,
                patch_line: None,
                reason: format!("文件名大小写别名冲突：已存在同一文件的修改块 {first}"),
            });
            continue;
        }
        seen.insert(key, raw.path.clone());
        let plan = match raw.action {
            Action::Modify => plan_modify(full, &base_dir, raw, &mut conflicts)?,
            Action::Add => plan_add(full, &base_dir, raw, &mut conflicts)?,
        };
        if let Some(plan) = plan {
            plans.push(plan);
        }
    }
    Ok((base_dir, plans, conflicts))
}

fn conflicts_error(conflicts: &[Conflict]) -> String {
    let details: Vec<String> = conflicts.iter().map(Conflict::describe).collect();
    format!("补丁预检失败（未写入任何文件）：{}", details.join("；"))
}

fn preview_value(
    base_dir: &Path,
    plans: &[FilePlan],
    conflicts: &[Conflict],
) -> Value {
    json!({
        "dry_run": true,
        "applied": false,
        "base_dir": normalize(base_dir),
        "files": plans.iter().map(FilePlan::to_json).collect::<Vec<_>>(),
        "conflicts": conflicts.iter().map(Conflict::to_json).collect::<Vec<_>>(),
    })
}

// ---------------------------------------------------------------------------
// 测试故障注入（仅 cfg(test) 生效）
// ---------------------------------------------------------------------------

#[cfg(test)]
#[derive(Clone, Copy, Default)]
pub(crate) struct PatchHook {
    pub(crate) replace_at: Option<usize>,
    pub(crate) rollback_at: Option<usize>,
    pub(crate) before_commit: Option<fn()>,
}

#[cfg(test)]
thread_local! {
    static PATCH_HOOK: RefCell<PatchHook> = RefCell::new(PatchHook::default());
}

#[cfg(test)]
pub(crate) fn with_patch_hook<T>(hook: PatchHook, f: impl FnOnce() -> T) -> T {
    let previous = PATCH_HOOK.with(|cell| cell.replace(hook));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    PATCH_HOOK.with(|cell| {
        cell.replace(previous);
    });
    match result {
        Ok(value) => value,
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

#[cfg(test)]
fn hook_should_fail_replace(index: usize) -> bool {
    PATCH_HOOK.with(|cell| cell.borrow().replace_at == Some(index))
}

#[cfg(not(test))]
fn hook_should_fail_replace(_index: usize) -> bool {
    false
}

#[cfg(test)]
fn hook_should_fail_rollback(index: usize) -> bool {
    PATCH_HOOK.with(|cell| cell.borrow().rollback_at == Some(index))
}

#[cfg(not(test))]
fn hook_should_fail_rollback(_index: usize) -> bool {
    false
}

#[cfg(test)]
fn hook_before_commit() {
    let callback = PATCH_HOOK.with(|cell| cell.borrow().before_commit);
    if let Some(callback) = callback {
        callback();
    }
}

#[cfg(not(test))]
fn hook_before_commit() {}

// ---------------------------------------------------------------------------
// 执行与回滚
// ---------------------------------------------------------------------------

fn detail_value(
    plans: &[FilePlan],
    applied: &[String],
    rolled_back: &[String],
    manual: &[String],
    phase: &str,
) -> Value {
    let files: Vec<Value> = plans
        .iter()
        .enumerate()
        .map(|(index, plan)| {
            json!({
                "index": index,
                "path": plan.rel_path,
                "target": normalize(&plan.target),
                "action": plan.action.as_str(),
                "old_version": plan.old_version,
                "new_version": plan.new_version,
                "backup": plan.backup_path.as_ref().map(|p| normalize(p)),
                "bytes_after": plan.new_bytes.len(),
            })
        })
        .collect();
    json!({
        "phase": phase,
        "files": files,
        "applied": applied,
        "rolled_back": rolled_back,
        "manual": manual,
    })
}

fn revalidate_before_commit(
    full: bool,
    base_dir: &Path,
    plans: &[FilePlan],
) -> Out<()> {
    for plan in plans {
        let target = resolve_create(base_dir, &plan.rel_path, full)
            .map_err(|error| ToolFailure::clean(format!("提交前路径复核失败（{}）：{error}", plan.rel_path)))?;
        if target != plan.target || sensitive(&target) {
            return Err(ToolFailure::clean(format!(
                "提交前路径复核失败（{}）：目标路径发生变化",
                plan.rel_path
            )));
        }
        match plan.action {
            Action::Modify => {
                let _ = check_regular_file(&target)?;
                let current = read_bytes_limited(&target)?;
                if content_version(&current) != *plan.old_version.as_ref().unwrap() {
                    return Err(ToolFailure::clean(format!(
                        "提交前版本校验失败（{}）：文件已被外部修改",
                        plan.rel_path
                    )));
                }
            }
            Action::Add => match fs::symlink_metadata(&target) {
                Ok(meta) => {
                    let _ = meta;
                    return Err(ToolFailure::clean(format!(
                        "提交前版本校验失败（{}）：目标已存在",
                        plan.rel_path
                    )));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    return Err(ToolFailure::clean(format!(
                        "提交前校验目标失败（{}）：{e}",
                        plan.rel_path
                    )));
                }
            },
        }
    }
    Ok(())
}

fn patch_execute(
    c: &Context,
    dry_run: bool,
    op: Option<&ActiveOp>,
) -> Out<(Value, Option<Value>)> {
    let args = &c.call.arguments;
    let patch = req_str(args, "patch")?;
    let base_dir_raw = opt_str(args, "base_dir")?;
    let raw_files = parse_patch(patch)?;
    let (base_dir, mut plans, conflicts) =
        plan_all(c.root, c.full, base_dir_raw, &raw_files)?;
    if dry_run {
        let value = preview_value(&base_dir, &plans, &conflicts);
        let value = ensure_data_size(value).map_err(ToolFailure::from)?;
        return Ok((value, None));
    }
    if !conflicts.is_empty() {
        return Err(ToolFailure::clean(conflicts_error(&conflicts)));
    }
    hook_before_commit();
    revalidate_before_commit(c.full, &base_dir, &plans)?;
    // 记录可恢复操作日志与备份，再在各自目录暂存新文件。
    let mut applied: Vec<String> = Vec::new();
    let mut rolled_back: Vec<String> = Vec::new();
    let mut manual: Vec<String> = Vec::new();
    if let Some(op) = op {
        for (index, plan) in plans.iter_mut().enumerate() {
            if let Some(old_bytes) = &plan.old_bytes {
                let backup = op.write_backup(index, old_bytes)?;
                plan.backup_path = Some(backup);
            }
            let _ = index;
        }
        op.update_detail(detail_value(&plans, &applied, &rolled_back, &manual, "staged"))?;
    }
    let mut staged: Vec<Option<tempfile::NamedTempFile>> = Vec::with_capacity(plans.len());
    for plan in &plans {
        let parent = plan.target.parent().ok_or("目标缺少父目录")?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)
            .map_err(|e| ToolFailure::clean(format!("暂存新文件失败（{}）：{e}", plan.rel_path)))?;
        temp.write_all(&plan.new_bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|e| ToolFailure::clean(format!("写入暂存文件失败（{}）：{e}", plan.rel_path)))?;
        staged.push(Some(temp));
    }
    let mut applied_indices: Vec<usize> = Vec::new();
    let mut failure: Option<String> = None;
    for (index, plan) in plans.iter().enumerate() {
        if hook_should_fail_replace(index) {
            failure = Some(format!("模拟替换失败（{}）", plan.rel_path));
            break;
        }
        let temp = staged[index].take().ok_or("暂存文件缺失")?;
        let result = match plan.action {
            Action::Modify => temp.persist(&plan.target).map(|_| ()).map_err(|e| e.error),
            Action::Add => temp
                .persist_noclobber(&plan.target)
                .map(|_| ())
                .map_err(|e| e.error),
        };
        match result {
            Ok(()) => {
                applied_indices.push(index);
                applied.push(plan.rel_path.clone());
                if let Some(op) = op {
                    let detail = detail_value(&plans, &applied, &rolled_back, &manual, "applying");
                    let _ = op.update_detail(detail);
                }
            }
            Err(error) => {
                failure = Some(format!("替换失败（{}）：{error}", plan.rel_path));
                // 若失败文件实际上已经是新内容，也纳入回滚范围。
                if let Ok(current) = fs::read(&plan.target) {
                    if content_version(&current) == plan.new_version {
                        applied_indices.push(index);
                        applied.push(plan.rel_path.clone());
                    }
                }
                break;
            }
        }
    }
    if let Some(reason) = failure {
        // 回滚已应用的修改/新增。
        let mut remaining: Vec<String> = Vec::new();
        for &index in applied_indices.iter().rev() {
            let plan = &plans[index];
            let label = plan.rel_path.clone();
            if hook_should_fail_rollback(index) {
                manual.push(label.clone());
                remaining.push(label);
                continue;
            }
            let current = fs::read(&plan.target).ok();
            let matches_new = current
                .as_deref()
                .map(|bytes| content_version(bytes) == plan.new_version)
                .unwrap_or(false);
            if !matches_new {
                manual.push(label.clone());
                if current.is_some() {
                    remaining.push(label);
                }
                continue;
            }
            match plan.action {
                Action::Modify => {
                    let old_bytes = plan.old_bytes.as_ref().unwrap();
                    let restored = save(&plan.target, old_bytes).is_ok()
                        && fs::read(&plan.target)
                            .map(|bytes| {
                                content_version(&bytes) == *plan.old_version.as_ref().unwrap()
                            })
                            .unwrap_or(false);
                    if restored {
                        rolled_back.push(label);
                    } else {
                        manual.push(label.clone());
                        remaining.push(label);
                    }
                }
                Action::Add => match fs::remove_file(&plan.target) {
                    Ok(()) => rolled_back.push(label),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => rolled_back.push(label),
                    Err(_) => {
                        manual.push(label.clone());
                        remaining.push(label);
                    }
                },
            }
        }
        applied = remaining;
        let message = format!(
            "补丁应用中途失败：{reason}。已应用：[{}]；已回滚：[{}]；需人工处理：[{}]",
            if applied.is_empty() {
                "无".to_string()
            } else {
                applied.join("、")
            },
            if rolled_back.is_empty() {
                "无".to_string()
            } else {
                rolled_back.join("、")
            },
            if manual.is_empty() {
                "无".to_string()
            } else {
                manual.join("、")
            }
        );
        let detail = detail_value(&plans, &applied, &rolled_back, &manual, "failed");
        if !manual.is_empty() || !applied.is_empty() {
            let mut failure = ToolFailure::unknown(message).with_detail(detail);
            if let Some(op) = op {
                // 保留备份文件供人工恢复；保留操作日志避免重放。
                let _ = op;
            }
            let _ = &mut failure;
            return Err(failure);
        }
        // 全部已回滚且无人工项：清理备份文件由调用方 clean 记录时保留日志目录中的备份无意义。
        if let Some(op) = op {
            for index in 0..plans.len() {
                op.remove_backup(index);
            }
        }
        return Err(ToolFailure::clean(message));
    }
    // 全部成功：清理备份并返回回执。
    if let Some(op) = op {
        for index in 0..plans.len() {
            op.remove_backup(index);
        }
    }
    let files: Vec<Value> = plans.iter().map(FilePlan::to_json).collect();
    let receipt = json!({
        "dry_run": false,
        "applied": true,
        "base_dir": normalize(&base_dir),
        "files": files,
        "conflicts": [],
    });
    let receipt = ensure_data_size(receipt).map_err(ToolFailure::from)?;
    let applied_labels: Vec<String> = plans.iter().map(|p| p.rel_path.clone()).collect();
    let detail = detail_value(&plans, &applied_labels, &[], &[], "completed");
    Ok((receipt, Some(detail)))
}

fn apply_patch(c: &Context) -> Result<Value> {
    let args = &c.call.arguments;
    validate_args(args)?;
    check_event_size(args)?;
    let dry_run = opt_bool(args, "dry_run", false)?;
    if dry_run {
        let (value, _) = patch_execute(c, true, None).map_err(|failure| failure.message)?;
        return Ok(value);
    }
    let handle = match reserve(c.call, "apply_patch", args)? {
        Reservation::Replay(receipt) => return Ok(receipt),
        Reservation::Active(handle) => handle,
    };
    match patch_execute(c, false, handle.as_ref()) {
        Ok((receipt, detail)) => {
            if let Some(op) = handle {
                op.complete(&receipt, detail)?;
            }
            Ok(receipt)
        }
        Err(failure) if failure.unknown => {
            let message = failure.message.clone();
            if let Some(op) = handle {
                op.unknown(&message, failure.detail);
            }
            Err(super::mutations::unknown_error(message))
        }
        Err(failure) => {
            if let Some(op) = handle {
                op.clean();
            }
            Err(failure.message)
        }
    }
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
    vec![super::registry::Tool {
        name: "apply_patch",
        description: "按 unified diff 精确修改或新增多个 UTF-8 文本文件，先校验全部块再落盘",
        parameters: object_schema(
            json!({
                "patch": {
                    "type": "string",
                    "minLength": 1,
                    "description": "unified diff 文本；最多 20 个文件，建议不超过 40 KiB"
                },
                "base_dir": {
                    "type": "string",
                    "default": ".",
                    "minLength": 1,
                    "description": "补丁应用的基准相对目录；默认使用有效工作目录"
                },
                "dry_run": {
                    "type": "boolean",
                    "default": false,
                    "description": "仅返回文件变更与冲突预览，不写入文件"
                }
            }),
            &["patch"],
        ),
        risk: super::registry::Risk::Write,
        execution: "desktop",
        revision: "1",
        supported_modes: &["write_approval", "auto_review", "full_access"],
        path_rule: super::registry::PathRule::None,
        execute: apply_patch,
    }]
}
