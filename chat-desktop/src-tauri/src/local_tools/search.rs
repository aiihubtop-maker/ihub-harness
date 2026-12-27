//! 文件名与内容检索：子串/Glob、字面量/正则、路径过滤与受限遍历。

use super::files::{
    arg_str, opt_bool, opt_string_list, opt_str, opt_u64, reject_unknown, Skips, MAX_TRAVERSAL,
};
use super::paths;
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde_json::{json, Value};
use std::io::ErrorKind;
use std::time::{Duration, Instant};

const ALL_MODES: &[&str] = &["write_approval", "auto_review", "full_access"];
const MAX_CONTENT_FILE_BYTES: u64 = 65536;
const MAX_RESULT_BYTES: usize = 90_000;
const SEARCH_TIME_LIMIT: Duration = Duration::from_secs(10);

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

fn query_param(description: &str) -> Value {
    json!({
        "type": "string",
        "description": description,
        "minLength": 1
    })
}

fn patterns_param(description: &str) -> Value {
    json!({
        "type": "array",
        "description": description,
        "items": {"type": "string", "minLength": 1}
    })
}

// ---------- 路径模式 ----------

#[derive(Clone)]
struct PathPattern {
    primary: globset::GlobMatcher,
    alternate: Option<globset::GlobMatcher>,
}

impl PathPattern {
    fn is_match(&self, path: &str) -> bool {
        self.primary.is_match(path)
            || self
                .alternate
                .as_ref()
                .map_or(false, |matcher| matcher.is_match(path))
    }
}

fn compile_glob(pattern: &str, case_sensitive: bool) -> std::result::Result<PathPattern, String> {
    let build = |text: &str| -> std::result::Result<globset::GlobMatcher, String> {
        globset::GlobBuilder::new(text)
            .case_insensitive(!case_sensitive)
            .literal_separator(true)
            .backslash_escape(false)
            .build()
            .map(|glob| glob.compile_matcher())
            .map_err(|e| e.to_string())
    };
    let primary = build(pattern)?;
    // `**/x` 按约定也匹配根目录下的 `x`。
    let alternate = pattern
        .strip_prefix("**/")
        .filter(|rest| !rest.is_empty())
        .map(build)
        .transpose()?;
    Ok(PathPattern { primary, alternate })
}

struct PatternSet {
    matchers: Vec<PathPattern>,
    dir_matchers: Vec<PathPattern>,
}

impl PatternSet {
    fn compile(patterns: &[String], case_sensitive: bool, label: &str) -> Result<Self> {
        let mut matchers = Vec::new();
        let mut dir_matchers = Vec::new();
        for raw in patterns {
            let pattern = raw.replace('\\', "/");
            if pattern.is_empty() {
                return Err(format!("{label}模式不能为空"));
            }
            let matcher = compile_glob(&pattern, case_sensitive)
                .map_err(|e| format!("无效的{label}模式 {raw}：{e}"))?;
            // `dir/**` 的目录前缀同样用于在进入前剪枝该目录本身。
            if let Some(base) = pattern.strip_suffix("/**") {
                let base = base.trim_end_matches('/');
                if !base.is_empty() {
                    if let Ok(dir_matcher) = compile_glob(base, case_sensitive) {
                        dir_matchers.push(dir_matcher);
                    }
                }
            }
            matchers.push(matcher);
        }
        Ok(Self {
            matchers,
            dir_matchers,
        })
    }

    fn is_empty(&self) -> bool {
        self.matchers.is_empty()
    }

    fn matches_file(&self, rel: &str) -> bool {
        self.matchers.iter().any(|matcher| matcher.is_match(rel))
    }

    fn excludes_dir(&self, rel: &str) -> bool {
        let with_slash = format!("{rel}/");
        self.matchers
            .iter()
            .any(|matcher| matcher.is_match(rel) || matcher.is_match(&with_slash))
            || self.dir_matchers.iter().any(|matcher| matcher.is_match(rel))
    }
}

// ---------- 公共辅助 ----------

fn ensure_root_dir(base: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(base).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "not_found：路径不存在".to_owned(),
        ErrorKind::PermissionDenied => "permission_denied：无法访问路径".to_owned(),
        _ => format!("无法访问路径：{e}"),
    })?;
    if link(&meta) {
        return Err("禁止链接和重解析点".into());
    }
    if !meta.is_dir() {
        return Err("路径不是目录".into());
    }
    fs::read_dir(base).map_err(|e| format!("无法读取目录：{e}"))?;
    Ok(())
}

fn resolve_base(c: &Context, raw: &str) -> Result<PathBuf> {
    let base = match c.path {
        Some(path) => path.to_path_buf(),
        None => paths::resolve(c.root, raw, c.full, false)?,
    };
    paths::check_target(c.root, &base, c.full)?;
    ensure_root_dir(&base)?;
    Ok(base)
}

fn collect_children(dir: &Path, skips: &mut Skips) -> Option<Vec<fs::DirEntry>> {
    let read = match fs::read_dir(dir) {
        Ok(read) => read,
        Err(_) => {
            skips.unreadable += 1;
            return None;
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
    Some(children)
}

fn rel_path(prefix: &str, name: &str) -> String {
    if prefix.is_empty() {
        name.to_owned()
    } else {
        format!("{prefix}/{name}")
    }
}

fn finish_result(
    entries: Vec<Value>,
    truncated: bool,
    reason: Option<&'static str>,
    skips: &Skips,
) -> Value {
    let hint = match reason {
        Some("max_entries") => {
            Value::String("已达到遍历上限（3000 项），请缩小目录范围或添加排除条件".into())
        }
        Some("max_results") => {
            Value::String("已达到返回数量上限，请缩小范围或增加过滤条件".into())
        }
        Some("time_limit") => Value::String("已达到检索时间上限，请缩小范围".into()),
        Some("response_size") => {
            Value::String("结果达到响应大小上限，请缩小范围或减少返回数量".into())
        }
        Some(other) => Value::String(format!("结果已截断（{other}），请缩小范围")),
        None => Value::Null,
    };
    json!({
        "entries": entries,
        "truncated": truncated,
        "truncated_reason": reason.map_or(Value::Null, |value| json!(value)),
        "hint": hint,
        "skipped": skips.total(),
        "skipped_reasons": skips.reasons(),
    })
}

// ---------- search_files ----------

enum MatchMode {
    Substring,
    Glob,
}

struct SearchFilesArgs {
    path: String,
    query: String,
    match_mode: MatchMode,
    case_sensitive: bool,
    exclude: PatternSet,
    max_results: usize,
}

fn parse_search_files_args(args: &Value) -> Result<SearchFilesArgs> {
    reject_unknown(
        args,
        &[
            "path",
            "query",
            "match_mode",
            "case_sensitive",
            "exclude",
            "max_results",
        ],
    )?;
    let path = arg_str(args, "path", true)?;
    let query = arg_str(args, "query", true)?;
    let mode = opt_str(args, "match_mode")?.unwrap_or_else(|| "substring".to_owned());
    let match_mode = match mode.as_str() {
        "substring" => MatchMode::Substring,
        "glob" => MatchMode::Glob,
        other => return Err(format!("未知匹配模式：{other}")),
    };
    let case_sensitive = opt_bool(args, "case_sensitive", true)?;
    let exclude_patterns = opt_string_list(args, "exclude")?;
    let exclude = PatternSet::compile(&exclude_patterns, true, "排除")?;
    let max_results = opt_u64(args, "max_results", 1, 200, 200)? as usize;
    Ok(SearchFilesArgs {
        path,
        query,
        match_mode,
        case_sensitive,
        exclude,
        max_results,
    })
}

fn search_files_tool(c: &Context) -> Result<Value> {
    let opts = parse_search_files_args(&c.call.arguments)?;
    let query_glob = match opts.match_mode {
        MatchMode::Substring => None,
        MatchMode::Glob => {
            let pattern = opts.query.replace('\\', "/");
            Some(
                compile_glob(&pattern, opts.case_sensitive)
                    .map_err(|e| format!("无效的 Glob 模式 {}：{e}", opts.query))?,
            )
        }
    };
    let base = resolve_base(c, &opts.path)?;
    let normalized_query = if opts.case_sensitive {
        opts.query.clone()
    } else {
        opts.query.to_lowercase()
    };

    let mut stack: Vec<(PathBuf, String)> = vec![(base.clone(), String::new())];
    let mut entries: Vec<Value> = Vec::new();
    let mut skips = Skips::default();
    let mut visited = 0usize;
    let mut size = 0usize;
    let mut truncated = false;
    let mut reason: Option<&'static str> = None;
    let started = Instant::now();

    'outer: while let Some((dir, prefix)) = stack.pop() {
        let Some(children) = collect_children(&dir, &mut skips) else {
            continue;
        };
        let mut subdirs: Vec<(PathBuf, String)> = Vec::new();
        for child in children {
            if visited >= MAX_TRAVERSAL {
                truncated = true;
                reason = Some("max_entries");
                break 'outer;
            }
            visited += 1;
            if started.elapsed() > SEARCH_TIME_LIMIT {
                truncated = true;
                reason = Some("time_limit");
                break 'outer;
            }
            let name = child.file_name();
            let name_text = name.to_string_lossy().into_owned();
            let rel = rel_path(&prefix, &name_text);
            let path = child.path();
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(_) => {
                    skips.unreadable += 1;
                    continue;
                }
            };
            if link(&meta) {
                skips.links += 1;
                continue;
            }
            if paths::sensitive_path(&path) || paths::system_protected(&path) {
                skips.sensitive += 1;
                continue;
            }
            if meta.is_dir() {
                if !opts.exclude.excludes_dir(&rel) {
                    subdirs.push((path, rel));
                }
                continue;
            }
            if !meta.is_file() {
                skips.other += 1;
                continue;
            }
            if opts.exclude.matches_file(&rel) {
                continue;
            }
            let matched = match query_glob.as_ref() {
                Some(glob) => glob.is_match(&rel),
                None if opts.case_sensitive => name_text.contains(&opts.query),
                None => name_text.to_lowercase().contains(&normalized_query),
            };
            if !matched {
                continue;
            }
            if entries.len() >= opts.max_results {
                truncated = true;
                reason = Some("max_results");
                break 'outer;
            }
            let add = rel.len() + 48;
            if size + add > MAX_RESULT_BYTES {
                truncated = true;
                reason = Some("response_size");
                break 'outer;
            }
            size += add;
            entries.push(json!({"path": rel, "directory": false}));
            if entries.len() >= opts.max_results {
                truncated = true;
                reason = Some("max_results");
                break 'outer;
            }
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }
    entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    Ok(finish_result(entries, truncated, reason, &skips))
}

// ---------- search_content ----------

struct SearchContentArgs {
    path: String,
    query: String,
    regex: bool,
    case_sensitive: bool,
    include: PatternSet,
    exclude: PatternSet,
    context_lines: usize,
    max_results: usize,
}

fn parse_search_content_args(args: &Value) -> Result<SearchContentArgs> {
    reject_unknown(
        args,
        &[
            "path",
            "query",
            "regex",
            "case_sensitive",
            "include",
            "exclude",
            "context_lines",
            "max_results",
        ],
    )?;
    let path = arg_str(args, "path", true)?;
    let query = arg_str(args, "query", true)?;
    let regex = opt_bool(args, "regex", false)?;
    let case_sensitive = opt_bool(args, "case_sensitive", true)?;
    let include_patterns = opt_string_list(args, "include")?;
    let exclude_patterns = opt_string_list(args, "exclude")?;
    let include = PatternSet::compile(&include_patterns, case_sensitive, "包含")?;
    let exclude = PatternSet::compile(&exclude_patterns, case_sensitive, "排除")?;
    let context_lines = opt_u64(args, "context_lines", 0, 5, 0)? as usize;
    let max_results = opt_u64(args, "max_results", 1, 200, 200)? as usize;
    Ok(SearchContentArgs {
        path,
        query,
        regex,
        case_sensitive,
        include,
        exclude,
        context_lines,
        max_results,
    })
}

fn search_content_tool(c: &Context) -> Result<Value> {
    let opts = parse_search_content_args(&c.call.arguments)?;
    let expression = if opts.regex {
        opts.query.clone()
    } else {
        regex::escape(&opts.query)
    };
    let matcher = regex::RegexBuilder::new(&expression)
        .case_insensitive(!opts.case_sensitive)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build()
        .map_err(|e| {
            if opts.regex {
                format!("无效的正则表达式：{e}")
            } else {
                format!("无效的搜索表达式：{e}")
            }
        })?;
    let base = resolve_base(c, &opts.path)?;

    let mut stack: Vec<(PathBuf, String)> = vec![(base, String::new())];
    let mut entries: Vec<Value> = Vec::new();
    let mut skips = Skips::default();
    let mut visited = 0usize;
    let mut size = 0usize;
    let mut hits = 0usize;
    let mut truncated = false;
    let mut reason: Option<&'static str> = None;
    let started = Instant::now();

    'outer: while let Some((dir, prefix)) = stack.pop() {
        let Some(children) = collect_children(&dir, &mut skips) else {
            continue;
        };
        let mut subdirs: Vec<(PathBuf, String)> = Vec::new();
        for child in children {
            if visited >= MAX_TRAVERSAL {
                truncated = true;
                reason = Some("max_entries");
                break 'outer;
            }
            visited += 1;
            if started.elapsed() > SEARCH_TIME_LIMIT {
                truncated = true;
                reason = Some("time_limit");
                break 'outer;
            }
            let name = child.file_name();
            let name_text = name.to_string_lossy().into_owned();
            let rel = rel_path(&prefix, &name_text);
            let path = child.path();
            let meta = match fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(_) => {
                    skips.unreadable += 1;
                    continue;
                }
            };
            if link(&meta) {
                skips.links += 1;
                continue;
            }
            if paths::sensitive_path(&path) || paths::system_protected(&path) {
                skips.sensitive += 1;
                continue;
            }
            if meta.is_dir() {
                if !opts.exclude.excludes_dir(&rel) {
                    subdirs.push((path, rel));
                }
                continue;
            }
            if !meta.is_file() {
                skips.other += 1;
                continue;
            }
            // 先过滤路径：排除优先于包含。
            if opts.exclude.matches_file(&rel) {
                continue;
            }
            if !opts.include.is_empty() && !opts.include.matches_file(&rel) {
                continue;
            }
            if meta.len() > MAX_CONTENT_FILE_BYTES {
                skips.too_large += 1;
                continue;
            }
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(_) => {
                    skips.unreadable += 1;
                    continue;
                }
            };
            if bytes.len() as u64 > MAX_CONTENT_FILE_BYTES {
                skips.too_large += 1;
                continue;
            }
            if bytes.contains(&0) {
                skips.binary += 1;
                continue;
            }
            let text = match String::from_utf8(bytes) {
                Ok(text) => text,
                Err(_) => {
                    skips.invalid_utf8 += 1;
                    continue;
                }
            };
            let lines: Vec<&str> = text.lines().collect();
            if lines.is_empty() {
                continue;
            }
            let mut file_matches: Vec<usize> = Vec::new();
            for (index, line) in lines.iter().enumerate() {
                if !matcher.is_match(line) {
                    continue;
                }
                if hits + file_matches.len() >= opts.max_results {
                    truncated = true;
                    reason = Some("max_results");
                    break;
                }
                file_matches.push(index);
            }
            let mut selected: Vec<usize> = Vec::new();
            if !file_matches.is_empty() {
                if opts.context_lines == 0 {
                    selected.extend(file_matches.iter().copied());
                } else {
                    for &matched in &file_matches {
                        let low = matched.saturating_sub(opts.context_lines);
                        let high = (matched + opts.context_lines).min(lines.len() - 1);
                        selected.extend(low..=high);
                    }
                    selected.sort_unstable();
                    selected.dedup();
                }
                for index in selected {
                    let snippet: String = lines[index].chars().take(300).collect();
                    let add = rel.len() + snippet.len() + 48;
                    if size + add > MAX_RESULT_BYTES {
                        truncated = true;
                        reason = Some("response_size");
                        break 'outer;
                    }
                    size += add;
                    let is_match = file_matches.binary_search(&index).is_ok();
                    if is_match {
                        hits += 1;
                    }
                    entries.push(json!({
                        "path": rel,
                        "line": index + 1,
                        "text": snippet,
                        "match": is_match,
                    }));
                }
            }
            if truncated && reason == Some("max_results") {
                break 'outer;
            }
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }
    Ok(finish_result(entries, truncated, reason, &skips))
}

// ---------- 工具注册定义 ----------

pub fn tools() -> Vec<Tool> {
    vec![
        Tool {
            name: "search_files",
            description: "按文件名子串或 Glob 模式递归搜索文件",
            parameters: object_schema(
                json!({
                    "path": path_param(),
                    "query": query_param("非空搜索词或 Glob 模式"),
                    "match_mode": {
                        "type": "string",
                        "description": "匹配方式：substring 按文件名子串，glob 按相对路径匹配",
                        "enum": ["substring", "glob"],
                        "default": "substring"
                    },
                    "case_sensitive": {
                        "type": "boolean",
                        "description": "是否区分大小写，默认 true",
                        "default": true
                    },
                    "exclude": patterns_param("排除的 Glob 模式列表，目录在进入前剪枝"),
                    "max_results": {
                        "type": "integer",
                        "description": "最多返回的命中数，1-200，默认 200",
                        "minimum": 1,
                        "maximum": 200,
                        "default": 200
                    }
                }),
                &["path", "query"],
            ),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::Existing,
            execute: search_files_tool,
        },
        Tool {
            name: "search_content",
            description: "按字面量或正则表达式逐行搜索文件内容并返回上下文",
            parameters: object_schema(
                json!({
                    "path": path_param(),
                    "query": query_param("非空文本或正则表达式"),
                    "regex": {
                        "type": "boolean",
                        "description": "是否按 Rust 正则解析搜索词，默认 false",
                        "default": false
                    },
                    "case_sensitive": {
                        "type": "boolean",
                        "description": "是否区分大小写，默认 true",
                        "default": true
                    },
                    "include": patterns_param("仅搜索匹配这些 Glob 模式的文件"),
                    "exclude": patterns_param("排除匹配这些 Glob 模式的文件与目录"),
                    "context_lines": {
                        "type": "integer",
                        "description": "每个匹配行的前后上下文行数，0-5，默认 0",
                        "minimum": 0,
                        "maximum": 5,
                        "default": 0
                    },
                    "max_results": {
                        "type": "integer",
                        "description": "最多返回的匹配行数，1-200，默认 200",
                        "minimum": 1,
                        "maximum": 200,
                        "default": 200
                    }
                }),
                &["path", "query"],
            ),
            risk: Risk::Read,
            execution: "desktop",
            revision: "2",
            supported_modes: ALL_MODES,
            path_rule: PathRule::Existing,
            execute: search_content_tool,
        },
    ]
}
