//! 只读文件工具：元信息、分段读取与目录分页。

use super::paths;
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde_json::{json, Value};
use std::io::ErrorKind;
use std::time::{SystemTime, UNIX_EPOCH};

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
pub(crate) const MAX_TRAVERSAL: usize = 3000;
const READ_PAGE_BYTES: usize = 16000;
const READ_MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PAGE_LIMIT: u64 = 200;

// ---------- 工具定义辅助 ----------

fn object_schema(properties: Value, required: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false
    })
}

fn path_param() -> Value {
    json!({
        "type": "string",
        "description": "工作区相对路径（完全访问可为绝对路径）",
        "minLength": 1
    })
}

// ---------- 参数校验与共享工具 ----------

/// 拒绝未知字段：根对象必须是对象且只包含允许的键。
pub(crate) fn reject_unknown(args: &Value, allowed: &[&str]) -> Result<()> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("未知参数：{key}"));
        }
    }
    Ok(())
}

pub(crate) fn arg_str(args: &Value, key: &str, non_empty: bool) -> Result<String> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    let value = map
        .get(key)
        .ok_or_else(|| format!("缺少字符串参数 {key}"))?;
    let text = value
        .as_str()
        .ok_or_else(|| format!("参数 {key} 必须为字符串"))?;
    if non_empty && text.is_empty() {
        return Err(format!("参数 {key} 不能为空"));
    }
    Ok(text.to_owned())
}

pub(crate) fn opt_bool(args: &Value, key: &str, default: bool) -> Result<bool> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get(key) {
        None => Ok(default),
        Some(Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!("参数 {key} 必须为布尔值")),
    }
}

pub(crate) fn opt_u64(args: &Value, key: &str, min: u64, max: u64, default: u64) -> Result<u64> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get(key) {
        None => Ok(default),
        Some(value) => match value.as_u64() {
            Some(number) if (min..=max).contains(&number) => Ok(number),
            Some(_) => Err(format!("参数 {key} 超出范围 {min}..={max}")),
            None => Err(format!("参数 {key} 必须为整数")),
        },
    }
}

pub(crate) fn opt_str(args: &Value, key: &str) -> Result<Option<String>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get(key) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(format!("参数 {key} 必须为字符串")),
    }
}

pub(crate) fn opt_string_list(args: &Value, key: &str) -> Result<Vec<String>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let text = item
                    .as_str()
                    .ok_or_else(|| format!("参数 {key} 的元素必须为字符串"))?;
                out.push(text.to_owned());
            }
            Ok(out)
        }
        Some(_) => Err(format!("参数 {key} 必须为字符串数组")),
    }
}

fn target_path(c: &Context, raw: &str) -> Result<PathBuf> {
    let path = match c.path {
        Some(path) => path.to_path_buf(),
        None => paths::resolve(c.root, raw, c.full, false)?,
    };
    paths::check_target(c.root, &path, c.full)?;
    Ok(path)
}

fn map_meta_error(e: std::io::Error) -> String {
    match e.kind() {
        ErrorKind::NotFound => "not_found：路径不存在".into(),
        ErrorKind::PermissionDenied => "permission_denied：无法访问路径".into(),
        ErrorKind::NotADirectory => "路径中的父级不是目录".into(),
        _ => format!("无法访问路径：{e}"),
    }
}

fn map_open_error(e: std::io::Error) -> String {
    match e.kind() {
        ErrorKind::NotFound => "not_found：文件不存在".into(),
        ErrorKind::PermissionDenied => "permission_denied：无法访问文件".into(),
        _ => format!("无法打开文件：{e}"),
    }
}

fn unix_secs(time: std::result::Result<SystemTime, std::io::Error>) -> Option<u64> {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

pub(crate) fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// 不透明游标编码：JSON 十六进制，避免依赖额外编码库。
pub(crate) fn encode_token(value: &Value) -> String {
    let text = value.to_string();
    let mut out = String::with_capacity(text.len() * 2);
    for byte in text.as_bytes() {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub(crate) fn decode_token(token: &str) -> Result<Value> {
    if token.is_empty() || token.len() > 8192 || token.len() % 2 != 0 {
        return Err("无效的游标".into());
    }
    let bytes = token.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let high = hex_value(bytes[index]).ok_or("无效的游标")?;
        let low = hex_value(bytes[index + 1]).ok_or("无效的游标")?;
        decoded.push((high << 4) | low);
        index += 2;
    }
    let text = String::from_utf8(decoded).map_err(|_| "无效的游标")?;
    serde_json::from_str(&text).map_err(|_| "无效的游标".to_owned())
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 按原因统计的跳过计数，两份搜索与目录列举共用。
#[derive(Default, Clone, Copy, Debug)]
pub(crate) struct Skips {
    pub links: u64,
    pub sensitive: u64,
    pub unreadable: u64,
    pub binary: u64,
    pub invalid_utf8: u64,
    pub too_large: u64,
    pub other: u64,
}

impl Skips {
    pub fn total(&self) -> u64 {
        self.links
            + self.sensitive
            + self.unreadable
            + self.binary
            + self.invalid_utf8
            + self.too_large
            + self.other
    }

    pub fn reasons(&self) -> Value {
        json!({
            "links": self.links,
            "sensitive": self.sensitive,
            "unreadable": self.unreadable,
            "binary": self.binary,
            "invalid_utf8": self.invalid_utf8,
            "too_large": self.too_large,
            "other": self.other,
        })
    }
}

// ---------- file_info ----------

fn file_info_tool(c: &Context) -> Result<Value> {
    reject_unknown(&c.call.arguments, &["path"])?;
    let raw = arg_str(&c.call.arguments, "path", true)?;
    let path = target_path(c, &raw)?;
    let meta = fs::symlink_metadata(&path).map_err(map_meta_error)?;
    if link(&meta) {
        return Err("禁止链接和重解析点".into());
    }
    let directory = meta.is_dir();
    let kind = if directory {
        "directory"
    } else if meta.is_file() {
        "file"
    } else {
        "other"
    };
    let extension = if meta.is_file() {
        path.extension()
            .and_then(|value| value.to_str())
            .map(|value| json!(value))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let modified = unix_secs(meta.modified()).ok_or("无法读取文件修改时间")?;
    let created = unix_secs(meta.created()).map_or(Value::Null, |value| json!(value));
    Ok(json!({
        "path": normalize(&path),
        "directory": directory,
        "bytes": meta.len(),
        "modified": modified,
        "kind": kind,
        "extension": extension,
        "readonly": meta.permissions().readonly(),
        "created": created,
        "version": paths::file_version(&meta),
    }))
}

// ---------- read_file ----------

#[derive(Default)]
struct ReadArgs {
    path: String,
    start_line: Option<u64>,
    end_line: Option<u64>,
    include_line_numbers: bool,
    cursor: Option<String>,
    has_new_params: bool,
}

fn opt_line(args: &Value, key: &str) -> Result<Option<u64>> {
    let map = args.as_object().ok_or("参数必须是对象")?;
    match map.get(key) {
        None => Ok(None),
        Some(value) => match value.as_u64() {
            Some(number) if number >= 1 => Ok(Some(number)),
            Some(_) => Err(format!("参数 {key} 必须大于等于 1")),
            None => Err(format!("参数 {key} 必须为整数")),
        },
    }
}

fn parse_read_args(args: &Value) -> Result<ReadArgs> {
    reject_unknown(
        args,
        &["path", "start_line", "end_line", "include_line_numbers", "cursor"],
    )?;
    let path = arg_str(args, "path", true)?;
    let start_line = opt_line(args, "start_line")?;
    let end_line = opt_line(args, "end_line")?;
    let include_line_numbers = opt_bool(args, "include_line_numbers", false)?;
    let cursor = opt_str(args, "cursor")?;
    if let Some(value) = cursor.as_deref() {
        if value.is_empty() {
            return Err("参数 cursor 不能为空".into());
        }
    }
    if cursor.is_some() && (start_line.is_some() || end_line.is_some()) {
        return Err("游标与显式行范围不能同时使用".into());
    }
    if let (Some(start), Some(end)) = (start_line, end_line) {
        if start > end {
            return Err("参数 start_line 不能大于 end_line".into());
        }
    }
    let has_new_params = start_line.is_some()
        || end_line.is_some()
        || cursor.is_some()
        || args
            .as_object()
            .map(|map| map.contains_key("include_line_numbers"))
            .unwrap_or(false);
    Ok(ReadArgs {
        path,
        start_line,
        end_line,
        include_line_numbers,
        cursor,
        has_new_params,
    })
}

struct ReadCursor {
    path: String,
    version: String,
    line: usize,
    offset: usize,
    end_line: Option<usize>,
}

fn parse_read_cursor(value: &Value) -> Result<ReadCursor> {
    let obj = value.as_object().ok_or("无效的游标")?;
    let path = obj
        .get("p")
        .and_then(Value::as_str)
        .ok_or("无效的游标")?
        .to_owned();
    let version = obj
        .get("v")
        .and_then(Value::as_str)
        .ok_or("无效的游标")?
        .to_owned();
    let line = obj
        .get("l")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .filter(|v| *v >= 1)
        .ok_or("无效的游标")?;
    let offset = obj
        .get("o")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .ok_or("无效的游标")?;
    let end_line = match obj.get("e") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .and_then(|v| usize::try_from(v).ok())
                .filter(|v| *v >= 1)
                .ok_or("无效的游标")?,
        ),
    };
    Ok(ReadCursor {
        path,
        version,
        line,
        offset,
        end_line,
    })
}

fn encode_read_cursor(
    path: &Path,
    version: &str,
    line: usize,
    offset: usize,
    end_line: Option<usize>,
) -> String {
    let end = end_line.map_or(Value::Null, |value| json!(value as u64));
    encode_token(&json!({
        "p": normalize(path),
        "v": version,
        "l": line as u64,
        "o": offset as u64,
        "e": end,
    }))
}

fn decode_text(bytes: Vec<u8>) -> Result<String> {
    if bytes.contains(&0) {
        return Err("文件包含二进制内容，无法作为文本读取".into());
    }
    String::from_utf8(bytes).map_err(|e| format!("文件不是有效的 UTF-8 文本：{e}"))
}

fn utf8_prefix(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn read_file_tool(c: &Context) -> Result<Value> {
    let opts = parse_read_args(&c.call.arguments)?;
    let path = target_path(c, &opts.path)?;
    let _locks = paths::PathLocks::acquire([path.as_path()])?;
    let guard = paths::PathGuard::capture(path.clone())?;

    let meta = fs::symlink_metadata(&path).map_err(map_meta_error)?;
    if link(&meta) {
        return Err("禁止链接和重解析点".into());
    }
    if !meta.is_file() {
        return Err("需要普通文件".into());
    }
    if meta.len() > READ_MAX_BYTES {
        return Err("文件过大，无法读取".into());
    }

    // 省略新参数且文件在单页内：保持旧返回值（UTF-8 文本）。
    if !opts.has_new_params && meta.len() <= READ_PAGE_BYTES as u64 {
        let file = fs::File::open(&path).map_err(map_open_error)?;
        let mut bytes = Vec::new();
        file.take((READ_PAGE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读取文件失败：{e}"))?;
        if bytes.len() <= READ_PAGE_BYTES {
            let text = decode_text(bytes)?;
            guard.verify_before_commit()?;
            return Ok(json!(text));
        }
    }

    let parsed_cursor = match opts.cursor.as_deref() {
        Some(token) => Some(parse_read_cursor(&decode_token(token)?)?),
        None => None,
    };

    let mut file = fs::File::open(&path).map_err(map_open_error)?;
    let before = file
        .metadata()
        .map_err(|e| format!("无法读取文件信息：{e}"))?;
    let version = paths::file_version(&before);
    if let Some(cursor) = parsed_cursor.as_ref() {
        if !same_path(&cursor.path, &normalize(&path)) {
            return Err("游标与当前文件不匹配".into());
        }
        if cursor.version != version {
            return Err("文件已变更，无法续读，请重新读取".into());
        }
    }
    let mut bytes = Vec::with_capacity(before.len().min(READ_MAX_BYTES) as usize);
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("读取文件失败：{e}"))?;
    let after = file
        .metadata()
        .map_err(|e| format!("无法读取文件信息：{e}"))?;
    if paths::file_version(&after) != version {
        return Err("文件在读取期间发生变化，请重试".into());
    }
    guard.verify_before_commit()?;
    let text = decode_text(bytes)?;
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();

    let (start, end_limit, start_offset, cursor_end) = match parsed_cursor.as_ref() {
        Some(cursor) => {
            if cursor.line > total {
                return Err("游标已失效，请重新读取".into());
            }
            let line_text = lines[cursor.line - 1];
            if cursor.offset >= line_text.len() || !line_text.is_char_boundary(cursor.offset) {
                return Err("无效的游标".into());
            }
            let end = cursor.end_line.unwrap_or(total);
            if cursor.line > end {
                return Err("无效的游标".into());
            }
            (cursor.line, end, cursor.offset, None)
        }
        None => {
            let start = usize::try_from(opts.start_line.unwrap_or(1)).unwrap_or(usize::MAX);
            let explicit_end = opts
                .end_line
                .map(|value| usize::try_from(value).unwrap_or(usize::MAX));
            let end = explicit_end.unwrap_or(total);
            (start, end, 0usize, explicit_end)
        }
    };

    let mut rendered: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut last_line: Option<usize> = None;
    let mut next_line: Option<usize> = None;
    let mut truncated = false;
    let mut out_cursor: Option<String> = None;

    if total > 0 && start <= total && start <= end_limit {
        let last = end_limit.min(total);
        let mut line_no = start;
        while line_no <= last {
            let raw_line = lines[line_no - 1];
            let line_offset = if line_no == start { start_offset } else { 0 };
            if line_offset > raw_line.len() || !raw_line.is_char_boundary(line_offset) {
                return Err("无效的游标".into());
            }
            let rest = &raw_line[line_offset..];
            let prefix = if opts.include_line_numbers {
                format!("{line_no}: ")
            } else {
                String::new()
            };
            let sep = usize::from(!rendered.is_empty());
            let full_len = sep + prefix.len() + rest.len();
            if used + full_len <= READ_PAGE_BYTES {
                rendered.push(format!("{prefix}{rest}"));
                used += full_len;
                last_line = Some(line_no);
                if line_no == last {
                    break;
                }
                line_no += 1;
                continue;
            }
            if rendered.is_empty() {
                let avail = READ_PAGE_BYTES.saturating_sub(prefix.len());
                let chunk = utf8_prefix(rest, avail);
                if chunk.is_empty() {
                    return Err("无法按 UTF-8 字符边界切分超长行".into());
                }
                rendered.push(format!("{prefix}{chunk}"));
                last_line = Some(line_no);
                let new_offset = line_offset + chunk.len();
                if new_offset < raw_line.len() {
                    truncated = true;
                    next_line = Some(line_no);
                    let end_for_cursor = match parsed_cursor.as_ref() {
                        Some(cursor) => cursor.end_line.or(cursor_end),
                        None => cursor_end,
                    };
                    out_cursor = Some(encode_read_cursor(
                        &path,
                        &version,
                        line_no,
                        new_offset,
                        end_for_cursor,
                    ));
                } else if line_no < last {
                    truncated = true;
                    next_line = Some(line_no + 1);
                }
                break;
            }
            truncated = true;
            next_line = Some(line_no);
            break;
        }
    }

    let start_out = start as u64;
    let end_out = last_line
        .map(|value| value as u64)
        .unwrap_or_else(|| start_out.saturating_sub(1));
    let cursor_json = out_cursor.map_or(Value::Null, Value::String);
    Ok(json!({
        "text": rendered.join("\n"),
        "start_line": start_out,
        "end_line": end_out,
        "next_line": next_line.map_or(Value::Null, |value| json!(value as u64)),
        "version": version,
        "truncated": truncated,
        "cursor": cursor_json,
        "next_cursor": cursor_json,
    }))
}

// ---------- list_directory ----------

struct ListArgs {
    path: String,
    recursive: bool,
    max_depth: u64,
    include_hidden: bool,
    include_metadata: bool,
    limit: usize,
    cursor: Option<String>,
}

fn parse_list_args(args: &Value) -> Result<ListArgs> {
    reject_unknown(
        args,
        &[
            "path",
            "recursive",
            "max_depth",
            "include_hidden",
            "include_metadata",
            "limit",
            "cursor",
        ],
    )?;
    let path = arg_str(args, "path", true)?;
    let recursive = opt_bool(args, "recursive", false)?;
    let max_depth = opt_u64(args, "max_depth", 1, 5, 1)?;
    if !recursive && max_depth > 1 {
        return Err("非递归列举不接受 max_depth 大于 1".into());
    }
    let include_hidden = opt_bool(args, "include_hidden", true)?;
    let include_metadata = opt_bool(args, "include_metadata", false)?;
    let limit = opt_u64(args, "limit", 1, MAX_PAGE_LIMIT, 100)? as usize;
    let cursor = opt_str(args, "cursor")?;
    if cursor.as_deref() == Some("") {
        return Err("参数 cursor 不能为空".into());
    }
    Ok(ListArgs {
        path,
        recursive,
        max_depth,
        include_hidden,
        include_metadata,
        limit,
        cursor,
    })
}

struct ListEntry {
    rel: String,
    directory: bool,
    kind: &'static str,
    bytes: u64,
    modified: Option<u64>,
}

struct Listing {
    entries: Vec<ListEntry>,
    skips: Skips,
    visit_truncated: bool,
    fingerprint: String,
}

fn fnv_bytes(hash: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *hash ^= u64::from(*byte);
        *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn is_hidden(name: &str, meta: &fs::Metadata) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x2 != 0 {
            return true;
        }
    }
    let _ = meta;
    false
}

fn collect_listing(
    root: &Path,
    recursive: bool,
    max_depth: u64,
    include_hidden: bool,
) -> Result<Listing> {
    let root_meta = fs::symlink_metadata(root).map_err(map_meta_error)?;
    if link(&root_meta) {
        return Err("禁止链接和重解析点".into());
    }
    if !root_meta.is_dir() {
        return Err("路径不是目录".into());
    }
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    fnv_bytes(&mut hash, normalize(root).as_bytes());
    fnv_bytes(&mut hash, paths::file_version(&root_meta).as_bytes());

    let mut entries: Vec<ListEntry> = Vec::new();
    let mut skips = Skips::default();
    let mut visit_truncated = false;
    let mut visited = 0usize;
    // (目录路径, 相对前缀, 当前深度)
    let mut stack: Vec<(PathBuf, String, u64)> = vec![(root.to_path_buf(), String::new(), 0)];
    'outer: while let Some((dir, prefix, depth)) = stack.pop() {
        let read = match fs::read_dir(&dir) {
            Ok(read) => read,
            Err(e) => {
                if depth == 0 {
                    return Err(format!("无法读取目录：{e}"));
                }
                skips.unreadable += 1;
                continue;
            }
        };
        let mut children = Vec::new();
        for item in read {
            match item {
                Ok(entry) => children.push(entry),
                Err(_) => skips.unreadable += 1,
            }
        }
        children.sort_by_key(|entry| entry.file_name());
        let mut subdirs: Vec<(PathBuf, String, u64)> = Vec::new();
        for child in children {
            if visited >= MAX_TRAVERSAL {
                visit_truncated = true;
                break 'outer;
            }
            visited += 1;
            let name = child.file_name();
            let name_text = name.to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name_text.clone()
            } else {
                format!("{prefix}/{name_text}")
            };
            let path = child.path();
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(_) => {
                    skips.unreadable += 1;
                    fnv_bytes(&mut hash, rel.as_bytes());
                    fnv_bytes(&mut hash, b"|unreadable");
                    continue;
                }
            };
            fnv_bytes(&mut hash, rel.as_bytes());
            fnv_bytes(&mut hash, b"|");
            fnv_bytes(&mut hash, paths::file_version(&meta).as_bytes());
            fnv_bytes(&mut hash, b"|");
            if link(&meta) {
                skips.links += 1;
                continue;
            }
            if paths::sensitive_path(&path) || paths::system_protected(&path) {
                skips.sensitive += 1;
                continue;
            }
            if !include_hidden && is_hidden(&name_text, &meta) {
                continue;
            }
            let directory = meta.is_dir();
            let kind = if directory {
                "directory"
            } else if meta.is_file() {
                "file"
            } else {
                "other"
            };
            let modified = unix_secs(meta.modified());
            entries.push(ListEntry {
                rel: rel.clone(),
                directory,
                kind,
                bytes: meta.len(),
                modified,
            });
            if directory && recursive && depth + 1 < max_depth {
                subdirs.push((path, rel, depth + 1));
            }
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }
    entries.sort_by(|a, b| a.rel.cmp(&b.rel));
    let fingerprint = format!("{hash:016x}");
    Ok(Listing {
        entries,
        skips,
        visit_truncated,
        fingerprint,
    })
}

struct ListCursor {
    path: String,
    filters: String,
    version: String,
    offset: usize,
}

fn parse_list_cursor(value: &Value) -> Result<ListCursor> {
    let obj = value.as_object().ok_or("无效的游标")?;
    let path = obj
        .get("p")
        .and_then(Value::as_str)
        .ok_or("无效的游标")?
        .to_owned();
    let filters = obj
        .get("f")
        .and_then(Value::as_str)
        .ok_or("无效的游标")?
        .to_owned();
    let version = obj
        .get("v")
        .and_then(Value::as_str)
        .ok_or("无效的游标")?
        .to_owned();
    let offset = obj
        .get("o")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .ok_or("无效的游标")?;
    Ok(ListCursor {
        path,
        filters,
        version,
        offset,
    })
}

fn list_directory_tool(c: &Context) -> Result<Value> {
    let opts = parse_list_args(&c.call.arguments)?;
    let path = target_path(c, &opts.path)?;
    let _locks = paths::PathLocks::acquire([path.as_path()])?;
    let guard = paths::PathGuard::capture(path.clone())?;
    let listing = collect_listing(
        &path,
        opts.recursive,
        opts.max_depth,
        opts.include_hidden,
    )?;
    guard.verify_before_commit()?;

    let filters = format!(
        "r={};d={};h={};m={}",
        u8::from(opts.recursive),
        opts.max_depth,
        u8::from(opts.include_hidden),
        u8::from(opts.include_metadata)
    );
    let normalized_path = normalize(&path);
    let total = listing.entries.len();
    let mut offset = 0usize;
    if let Some(token) = opts.cursor.as_deref() {
        let cursor = parse_list_cursor(&decode_token(token)?)?;
        if !same_path(&cursor.path, &normalized_path) {
            return Err("游标与当前目录不匹配，请重新列举".into());
        }
        if cursor.filters != filters {
            return Err("游标与当前过滤条件不匹配，请重新列举".into());
        }
        if cursor.version != listing.fingerprint {
            return Err("目录内容已变化，请重新列举".into());
        }
        if cursor.offset >= total {
            return Err("游标已失效，请重新列举".into());
        }
        offset = cursor.offset;
    }

    let end = (offset + opts.limit).min(total);
    let more = end < total;
    let mut next_cursor: Option<String> = None;
    if more && end > offset {
        next_cursor = Some(encode_token(&json!({
            "p": normalized_path,
            "f": filters,
            "v": listing.fingerprint,
            "o": end as u64,
        })));
    }
    let truncated = listing.visit_truncated || more;
    let truncated_reason = if listing.visit_truncated {
        Some("traversal_limit")
    } else {
        None
    };

    let hint = match truncated_reason {
        Some("traversal_limit") => {
            Value::String("已达到遍历上限（3000 项），请缩小目录范围或添加过滤条件".into())
        }
        Some(other) => Value::String(format!("结果已截断（{other}），请缩小范围")),
        None => Value::Null,
    };
    let page: Vec<Value> = listing.entries[offset..end]
        .iter()
        .map(|entry| {
            let mut obj = serde_json::Map::new();
            obj.insert("path".into(), json!(entry.rel));
            obj.insert("directory".into(), json!(entry.directory));
            if opts.include_metadata {
                obj.insert("kind".into(), json!(entry.kind));
                obj.insert("bytes".into(), json!(entry.bytes));
                obj.insert(
                    "modified".into(),
                    entry.modified.map_or(Value::Null, |value| json!(value)),
                );
            }
            Value::Object(obj)
        })
        .collect();

    Ok(json!({
        "entries": page,
        "next_cursor": next_cursor.map_or(Value::Null, Value::String),
        "truncated": truncated,
        "truncated_reason": truncated_reason.map_or(Value::Null, |value| json!(value)),
        "hint": hint,
        "skipped": listing.skips.total(),
        "skipped_reasons": listing.skips.reasons(),
    }))
}

// ---------- 工具注册定义 ----------

pub fn tools() -> Vec<Tool> {
    vec![
        Tool {
            name: "list_directory",
            description: "列出目录条目，支持递归、元数据与游标分页",
            parameters: object_schema(
                json!({
                    "path": path_param(),
                    "recursive": {
                        "type": "boolean",
                        "description": "是否递归列举，默认 false",
                        "default": false
                    },
                    "max_depth": {
                        "type": "integer",
                        "description": "递归深度，1-5，默认 1；非递归只接受 1",
                        "minimum": 1,
                        "maximum": 5,
                        "default": 1
                    },
                    "include_hidden": {
                        "type": "boolean",
                        "description": "是否包含隐藏条目，默认 true",
                        "default": true
                    },
                    "include_metadata": {
                        "type": "boolean",
                        "description": "是否附带类型、字节数与修改时间，默认 false",
                        "default": false
                    },
                    "limit": {
                        "type": "integer",
                        "description": "单页最大条目数，1-200，默认 100",
                        "minimum": 1,
                        "maximum": 200,
                        "default": 100
                    },
                    "cursor": {
                        "type": "string",
                        "description": "上一页返回的翻页游标",
                        "minLength": 1
                    }
                }),
                &["path"],
            ),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::Existing,
            execute: list_directory_tool,
        },
        Tool {
            name: "read_file",
            description: "读取 UTF-8 文本文件，支持按行分段与超长行续读",
            parameters: object_schema(
                json!({
                    "path": path_param(),
                    "start_line": {
                        "type": "integer",
                        "description": "起始行号，从 1 起算并包含",
                        "minimum": 1
                    },
                    "end_line": {
                        "type": "integer",
                        "description": "结束行号，从 1 起算并包含",
                        "minimum": 1
                    },
                    "include_line_numbers": {
                        "type": "boolean",
                        "description": "是否在每行前附带行号，默认 false",
                        "default": false
                    },
                    "cursor": {
                        "type": "string",
                        "description": "超长行续读游标，与显式行范围互斥",
                        "minLength": 1
                    }
                }),
                &["path"],
            ),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::Existing,
            execute: read_file_tool,
        },
        Tool {
            name: "file_info",
            description: "查询文件或目录自身的元数据，不读取正文也不递归统计",
            parameters: object_schema(json!({"path": path_param()}), &["path"]),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::Existing,
            execute: file_info_tool,
        },
    ]
}
