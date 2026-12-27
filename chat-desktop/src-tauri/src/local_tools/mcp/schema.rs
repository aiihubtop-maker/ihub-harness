//! MCP 工具命名、描述、Schema 归一化与 revision 计算。
//!
//! 归一化结果必须同时通过 DialogManager 与 AgentPlatform 的 v2 内联 Schema 校验：
//! 禁止外部/内部引用、禁用关键字、远程地址字面量、超过 8 层嵌套与非 object 根节点。

use crate::local_tools::registry::Risk;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub const MAX_TOOL_NAME_LEN: usize = 64;
pub const MAX_DESCRIPTION_CHARS: usize = 1024;
pub const MAX_SCHEMA_DEPTH: usize = 8;
pub const MAX_JSON_DEPTH: usize = 64;

const FORBIDDEN_SCHEMA_KEYS: &[&str] = &[
    "$ref",
    "$defs",
    "$id",
    "$schema",
    "$anchor",
    "$dynamicRef",
    "$dynamicAnchor",
    "$recursiveRef",
    "$recursiveAnchor",
    "script",
    "scripts",
    "code",
    "exec",
    "executable",
    "shell",
    "command",
    "endpoint",
    "url",
    "uri",
    "href",
    "remote",
    "handler",
    "module",
    "binary",
    "eval",
    "run",
];

const STRIPPED_ANNOTATION_KEYS: &[&str] = &[
    "$schema",
    "$id",
    "$comment",
    "$anchor",
    "$defs",
    "definitions",
    "examples",
];

const VALID_JSON_TYPES: &[&str] = &[
    "object", "array", "string", "number", "integer", "boolean", "null",
];

pub fn validate_server_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 20 {
        return Err("服务 ID 长度须为 1–20 个字符".into());
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("服务 ID 仅允许字母、数字与连字符（-）".into());
    }
    Ok(())
}

/// 生成符合 `^[A-Za-z0-9_-]{1,64}$` 的 MCP 工具映射名：`mcp__<server_id>__<tool>`。
pub fn map_tool_name(server_id: &str, raw_name: &str) -> Result<String, String> {
    validate_server_id(server_id)?;
    let trimmed = raw_name.trim();
    if trimmed.is_empty() {
        return Err("MCP 工具名为空".into());
    }
    let sanitized: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let full = format!("mcp__{server_id}__{sanitized}");
    if full.len() > MAX_TOOL_NAME_LEN {
        return Err(format!(
            "映射后的工具名超过 {MAX_TOOL_NAME_LEN} 字符（当前 {} 字符）",
            full.len()
        ));
    }
    Ok(full)
}

/// 拼接服务前缀并按字符数截断（只影响给模型的提示，不影响执行）。
pub fn format_description(server_name: &str, raw_desc: &str) -> String {
    let label = server_name.trim();
    let body = raw_desc.trim();
    let combined = if body.is_empty() {
        format!("[MCP:{label}]")
    } else {
        format!("[MCP:{label}] {body}")
    };
    let count = combined.chars().count();
    if count <= MAX_DESCRIPTION_CHARS {
        return combined;
    }
    let mut out: String = combined.chars().take(MAX_DESCRIPTION_CHARS - 1).collect();
    out.push('…');
    out
}

/// 将 MCP `inputSchema` 归一化为可通过 DM 与 Platform v2 校验的内联 JSON Schema。
pub fn normalize_schema(raw: Option<&Value>) -> Result<Value, String> {
    let source = match raw {
        None | Some(Value::Null) => json!({ "type": "object", "properties": {} }),
        Some(v) => v.clone(),
    };
    let Some(root_obj) = source.as_object() else {
        return Err("工具 inputSchema 必须是 JSON 对象".into());
    };

    let defs = collect_defs(root_obj);
    let mut visiting = HashSet::new();
    let mut normalized = resolve_node(&source, &defs, &mut visiting)?;

    let Some(obj) = normalized.as_object_mut() else {
        return Err("归一化后的 Schema 根节点必须是 JSON 对象".into());
    };

    match obj.get("type") {
        Some(Value::String(t)) if t == "object" => {}
        Some(Value::Array(arr))
            if arr.len() == 1 && arr[0].as_str() == Some("object") =>
        {
            obj.insert("type".into(), Value::String("object".into()));
        }
        None => {
            obj.insert("type".into(), Value::String("object".into()));
        }
        _ => return Err("工具参数 Schema 根节点 type 必须为 object".into()),
    }

    validate_inline_schema(&normalized, 1, 1)?;
    Ok(canonical_value(&normalized))
}

fn collect_defs(root: &Map<String, Value>) -> BTreeMap<String, Value> {
    let mut defs = BTreeMap::new();
    for container in ["$defs", "definitions"] {
        if let Some(Value::Object(map)) = root.get(container) {
            for (k, v) in map {
                defs.insert(format!("#/{container}/{k}"), v.clone());
            }
        }
    }
    defs
}

fn unescape_pointer_segment(seg: &str) -> String {
    seg.replace("~1", "/").replace("~0", "~")
}

fn lookup_ref<'a>(reference: &str, defs: &'a BTreeMap<String, Value>) -> Option<&'a Value> {
    if let Some(v) = defs.get(reference) {
        return Some(v);
    }
    let rest = reference.strip_prefix("#/")?;
    let mut parts = rest.splitn(2, '/');
    let container = parts.next()?;
    let raw_key = parts.next()?;
    if container != "$defs" && container != "definitions" {
        return None;
    }
    let key = unescape_pointer_segment(raw_key);
    defs.get(&format!("#/{container}/{key}"))
}

fn resolve_node(
    node: &Value,
    defs: &BTreeMap<String, Value>,
    visiting: &mut HashSet<String>,
) -> Result<Value, String> {
    match node {
        Value::Bool(b) => Ok(Value::Bool(*b)),
        Value::Object(map) => {
            let mut merged = Map::new();
            if let Some(ref_val) = map.get("$ref") {
                let reference = ref_val
                    .as_str()
                    .ok_or_else(|| "$ref 必须是字符串".to_string())?;
                if !visiting.insert(reference.to_string()) {
                    return Err(format!("Schema 存在循环引用：{reference}"));
                }
                let target = lookup_ref(reference, defs)
                    .ok_or_else(|| format!("不支持的 Schema 引用：{reference}"))?;
                let resolved_target = resolve_node(target, defs, visiting)?;
                visiting.remove(reference);
                let target_obj = resolved_target
                    .as_object()
                    .ok_or_else(|| format!("引用目标不是对象：{reference}"))?;
                for (k, v) in target_obj {
                    merged.insert(k.clone(), v.clone());
                }
            }

            for (key, value) in map {
                if key == "$ref" || STRIPPED_ANNOTATION_KEYS.contains(&key.as_str()) {
                    continue;
                }
                match key.as_str() {
                    "properties" | "patternProperties" | "dependentSchemas" => {
                        let sub = value
                            .as_object()
                            .ok_or_else(|| format!("Schema {key} 必须是对象"))?;
                        let mut out = Map::new();
                        for (prop, prop_schema) in sub {
                            out.insert(prop.clone(), resolve_node(prop_schema, defs, visiting)?);
                        }
                        merged.insert(key.clone(), Value::Object(out));
                    }
                    "items" => {
                        if let Some(arr) = value.as_array() {
                            let mut out = Vec::with_capacity(arr.len());
                            for item in arr {
                                out.push(resolve_node(item, defs, visiting)?);
                            }
                            merged.insert("prefixItems".into(), Value::Array(out));
                        } else {
                            merged.insert(
                                "items".into(),
                                resolve_node(value, defs, visiting)?,
                            );
                        }
                    }
                    "additionalProperties"
                    | "additionalItems"
                    | "not"
                    | "contains"
                    | "if"
                    | "then"
                    | "else"
                    | "propertyNames"
                    | "unevaluatedProperties"
                    | "unevaluatedItems" => {
                        merged.insert(key.clone(), resolve_node(value, defs, visiting)?);
                    }
                    "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                        let arr = value
                            .as_array()
                            .ok_or_else(|| format!("Schema {key} 必须是数组"))?;
                        let mut out = Vec::with_capacity(arr.len());
                        for item in arr {
                            out.push(resolve_node(item, defs, visiting)?);
                        }
                        merged.insert(key.clone(), Value::Array(out));
                    }
                    "dependencies" => {
                        let sub = value
                            .as_object()
                            .ok_or_else(|| "Schema dependencies 必须是对象".to_string())?;
                        let mut out = Map::new();
                        for (dep_k, dep_v) in sub {
                            if dep_v.is_object() {
                                out.insert(dep_k.clone(), resolve_node(dep_v, defs, visiting)?);
                            } else {
                                out.insert(dep_k.clone(), dep_v.clone());
                            }
                        }
                        merged.insert(key.clone(), Value::Object(out));
                    }
                    _ => {
                        merged.insert(key.clone(), value.clone());
                    }
                }
            }
            Ok(Value::Object(merged))
        }
        _ => Err("Schema 节点必须是对象或布尔值".into()),
    }
}

fn looks_like_remote_address(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("//") {
        return true;
    }
    let Some(pos) = trimmed.find("://") else {
        return false;
    };
    let scheme = &trimmed[..pos];
    let mut bytes = scheme.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
}

fn validate_inline_schema(node: &Value, schema_depth: usize, json_depth: usize) -> Result<(), String> {
    if schema_depth > MAX_SCHEMA_DEPTH {
        return Err(format!("Schema 嵌套超过 {MAX_SCHEMA_DEPTH} 层"));
    }
    if json_depth > MAX_JSON_DEPTH {
        return Err("Schema JSON 嵌套过深".into());
    }
    match node {
        Value::Bool(_) => Ok(()),
        Value::Object(map) => {
            for (key, value) in map {
                if FORBIDDEN_SCHEMA_KEYS.contains(&key.as_str()) {
                    return Err(format!("Schema 包含禁用关键字：{key}"));
                }
                if let Some(s) = value.as_str() {
                    if looks_like_remote_address(s) {
                        return Err(format!("Schema 字段 {key} 包含远程地址"));
                    }
                }
                match key.as_str() {
                    "properties" | "patternProperties" | "dependentSchemas" => {
                        let sub = value
                            .as_object()
                            .ok_or_else(|| format!("Schema {key} 必须是对象"))?;
                        for child in sub.values() {
                            validate_inline_schema(child, schema_depth + 1, json_depth + 2)?;
                        }
                    }
                    "items"
                    | "additionalProperties"
                    | "additionalItems"
                    | "not"
                    | "contains"
                    | "if"
                    | "then"
                    | "else"
                    | "propertyNames"
                    | "unevaluatedProperties"
                    | "unevaluatedItems" => {
                        if key == "items" {
                            if let Some(arr) = value.as_array() {
                                for item in arr {
                                    validate_inline_schema(item, schema_depth + 1, json_depth + 2)?;
                                }
                                continue;
                            }
                        }
                        if value.is_object() || value.is_boolean() {
                            validate_inline_schema(value, schema_depth + 1, json_depth + 1)?;
                        } else {
                            return Err(format!("Schema {key} 必须是对象或布尔值"));
                        }
                    }
                    "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                        let arr = value
                            .as_array()
                            .ok_or_else(|| format!("Schema {key} 必须是数组"))?;
                        for item in arr {
                            validate_inline_schema(item, schema_depth + 1, json_depth + 2)?;
                        }
                    }
                    "dependencies" => {
                        let sub = value
                            .as_object()
                            .ok_or_else(|| "Schema dependencies 必须是对象".to_string())?;
                        for dep in sub.values() {
                            if dep.is_object() {
                                validate_inline_schema(dep, schema_depth + 1, json_depth + 2)?;
                            } else if let Some(arr) = dep.as_array() {
                                if !arr.iter().all(|v| v.is_string()) {
                                    return Err("Schema dependencies 包含非法条目".into());
                                }
                            } else {
                                return Err("Schema dependencies 包含非法条目".into());
                            }
                        }
                    }
                    "required" => {
                        let arr = value
                            .as_array()
                            .ok_or_else(|| "Schema required 必须是字符串数组".to_string())?;
                        if !arr.iter().all(|v| v.is_string()) {
                            return Err("Schema required 必须是字符串数组".into());
                        }
                    }
                    "type" => match value {
                        Value::String(s) => {
                            if !VALID_JSON_TYPES.contains(&s.as_str()) {
                                return Err(format!("Schema type 非法：{s}"));
                            }
                        }
                        Value::Array(arr) if !arr.is_empty() => {
                            for item in arr {
                                let Some(s) = item.as_str() else {
                                    return Err("Schema type 数组元素必须是字符串".into());
                                };
                                if !VALID_JSON_TYPES.contains(&s) {
                                    return Err(format!("Schema type 非法：{s}"));
                                }
                            }
                        }
                        _ => return Err("Schema type 非法".into()),
                    },
                    "enum" => {
                        let arr = value
                            .as_array()
                            .ok_or_else(|| "Schema enum 必须是数组".to_string())?;
                        for item in arr {
                            scan_literal(item, json_depth + 1)?;
                        }
                    }
                    _ => {
                        scan_literal(value, json_depth + 1)?;
                    }
                }
            }
            Ok(())
        }
        _ => Err("Schema 节点必须是对象或布尔值".into()),
    }
}

fn scan_literal(value: &Value, json_depth: usize) -> Result<(), String> {
    if json_depth > MAX_JSON_DEPTH {
        return Err("Schema 字面量嵌套过深".into());
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
        Value::String(s) => {
            if looks_like_remote_address(s) {
                return Err("Schema 字面量包含远程地址".into());
            }
            Ok(())
        }
        Value::Array(arr) => {
            for item in arr {
                scan_literal(item, json_depth + 1)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for child in map.values() {
                scan_literal(child, json_depth + 1)?;
            }
            Ok(())
        }
    }
}

pub fn canonical_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: Vec<(&String, &Value)> = map.iter().collect();
            sorted.sort_by(|(a, _), (b, _)| a.cmp(b));
            let mut out = Map::with_capacity(map.len());
            for (k, v) in sorted {
                out.insert(k.clone(), canonical_value(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonical_value).collect()),
        _ => value.clone(),
    }
}

/// 计算 MCP 工具 revision：`mcp-` + SHA-256 前 16 位十六进制。
pub fn compute_revision(
    server_id: &str,
    raw_name: &str,
    description: &str,
    parameters: &Value,
    risk: Risk,
) -> String {
    let payload = canonical_value(&json!({
        "description": description,
        "parameters": parameters,
        "raw_name": raw_name,
        "risk": risk,
        "server_id": server_id,
    }));
    let encoded = serde_json::to_vec(&payload).unwrap_or_default();
    let digest = Sha256::digest(&encoded);
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("mcp-{hex}")
}
