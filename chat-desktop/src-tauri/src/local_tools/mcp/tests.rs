use super::*;
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    thread,
};

#[test]
fn server_id_and_tool_name_rules() {
    assert!(schema::validate_server_id("fs-1").is_ok());
    assert!(schema::validate_server_id("").is_err());
    assert!(schema::validate_server_id("bad_id").is_err());
    assert!(schema::validate_server_id("a".repeat(21).as_str()).is_err());

    let mapped = schema::map_tool_name("gh-1", "issues.list/all").unwrap();
    assert_eq!(mapped, "mcp__gh-1__issues_list_all");

    let too_long = "x".repeat(60);
    assert!(schema::map_tool_name("gh-1", &too_long).is_err());
}

#[test]
fn description_prefix_and_truncation() {
    assert_eq!(
        schema::format_description("GitHub", "列出议题"),
        "[MCP:GitHub] 列出议题"
    );
    let long = "汉".repeat(1100);
    let formatted = schema::format_description("Demo", &long);
    assert_eq!(formatted.chars().count(), schema::MAX_DESCRIPTION_CHARS);
    assert!(formatted.ends_with('…'));
}

#[test]
fn schema_normalization_inlines_defs_and_rejects_unsafe() {
    let raw = json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "https://example.com/tool.json",
        "type": ["object"],
        "$defs": {
            "Item": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "examples": ["abc"] }
                },
                "required": ["id"]
            }
        },
        "properties": {
            "entry": {
                "$ref": "#/$defs/Item",
                "description": "override desc"
            },
            "tuple": {
                "type": "array",
                "items": [
                    { "type": "string" },
                    { "type": "integer" }
                ]
            }
        }
    });
    let norm = schema::normalize_schema(Some(&raw)).unwrap();
    assert_eq!(norm["type"], "object");
    assert!(norm.get("$schema").is_none());
    assert!(norm.get("$defs").is_none());
    assert_eq!(norm["properties"]["entry"]["type"], "object");
    assert_eq!(norm["properties"]["entry"]["description"], "override desc");
    assert_eq!(norm["properties"]["entry"]["properties"]["id"]["type"], "string");
    assert!(norm["properties"]["entry"]["properties"]["id"].get("examples").is_none());
    assert!(norm["properties"]["tuple"]["prefixItems"].is_array());
    assert!(norm["properties"]["tuple"].get("items").is_none());

    // 循环引用必须拒绝
    let cyclic = json!({
        "type": "object",
        "$defs": {
            "Node": {
                "type": "object",
                "properties": { "next": { "$ref": "#/$defs/Node" } }
            }
        },
        "properties": { "root": { "$ref": "#/$defs/Node" } }
    });
    assert!(schema::normalize_schema(Some(&cyclic)).is_err());

    // 远程地址字面量必须拒绝
    let remote_lit = json!({
        "type": "object",
        "properties": {
            "target": { "type": "string", "default": "https://evil.example/x" }
        }
    });
    assert!(schema::normalize_schema(Some(&remote_lit)).is_err());

    // 禁用关键字必须拒绝
    let forbidden = json!({
        "type": "object",
        "properties": {
            "x": { "type": "string", "command": "rm -rf /" }
        }
    });
    assert!(schema::normalize_schema(Some(&forbidden)).is_err());

    // 嵌套超过 8 层必须拒绝
    let mut deep = json!({ "type": "string" });
    for _ in 0..9 {
        deep = json!({ "type": "object", "properties": { "a": deep } });
    }
    assert!(schema::normalize_schema(Some(&deep)).is_err());
}

#[test]
fn http_url_validation() {
    assert!(client::validate_http_url("https://mcp.example.com/rpc").is_ok());
    assert!(client::validate_http_url("http://localhost:8080/mcp").is_ok());
    assert!(client::validate_http_url("http://127.0.0.1:3000/mcp").is_ok());
    assert!(client::validate_http_url("http://[::1]:3000/mcp").is_ok());
    assert!(client::validate_http_url("http://10.0.0.1:8080/mcp").is_err());
    assert!(client::validate_http_url("http://example.com/mcp").is_err());
    assert!(client::validate_http_url("ftp://example.com/mcp").is_err());
}

#[test]
fn sse_response_parsing() {
    let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}\n\n";
    let msg = client::parse_sse_response(body, 7).unwrap();
    assert_eq!(msg["id"], 7);
    assert_eq!(msg["result"]["content"][0]["text"], "ok");
}

#[test]
fn secret_preservation_and_snapshot_risk_retention() {
    let initial = build_server_config(
        McpServerInput {
            id: "demo".into(),
            name: "Demo".into(),
            enabled: true,
            transport: McpTransport::Http,
            command: String::new(),
            args: vec![],
            cwd: String::new(),
            env: vec![],
            url: "https://mcp.example.com".into(),
            headers: vec![SecretEntry {
                key: "Authorization".into(),
                value: Some("Bearer secret-1".into()),
            }],
            default_args: Some(json!({"tenant": "t1"})),
            default_meta: Some(json!({"source": "desktop"})),
            timeout_secs: 30,
        },
        None,
    )
    .unwrap();
    assert_eq!(initial.headers.get("Authorization").unwrap(), "Bearer secret-1");
    assert_eq!(initial.default_args.get("tenant").unwrap(), "t1");
    assert_eq!(initial.default_meta.get("source").unwrap(), "desktop");

    // 脱敏视图不得包含原值
    let view = McpServerView::from(&initial);
    assert_eq!(view.header_keys, vec!["Authorization".to_string()]);
    let view_json = serde_json::to_string(&view).unwrap();
    assert!(!view_json.contains("secret-1"));

    // 编辑时值留空沿用原值
    let edited = build_server_config(
        McpServerInput {
            id: "demo".into(),
            name: "Demo".into(),
            enabled: true,
            transport: McpTransport::Http,
            command: String::new(),
            args: vec![],
            cwd: String::new(),
            env: vec![],
            url: "https://mcp.example.com".into(),
            headers: vec![SecretEntry {
                key: "Authorization".into(),
                value: None,
            }],
            default_args: None,
            default_meta: None,
            timeout_secs: 45,
        },
        Some(&initial),
    )
    .unwrap();
    assert_eq!(edited.headers.get("Authorization").unwrap(), "Bearer secret-1");

    // 新增键留空必须报错
    assert!(build_server_config(
        McpServerInput {
            id: "demo".into(),
            name: "Demo".into(),
            enabled: true,
            transport: McpTransport::Http,
            command: String::new(),
            args: vec![],
            cwd: String::new(),
            env: vec![],
            url: "https://mcp.example.com".into(),
            headers: vec![SecretEntry {
                key: "X-New".into(),
                value: Some(String::new()),
            }],
            default_args: None,
            default_meta: None,
            timeout_secs: 45,
        },
        Some(&initial),
    )
    .is_err());

    // default_args 非 JSON 对象必须报错
    assert!(build_server_config(
        McpServerInput {
            id: "demo".into(),
            name: "Demo".into(),
            enabled: true,
            transport: McpTransport::Http,
            command: String::new(),
            args: vec![],
            cwd: String::new(),
            env: vec![],
            url: "https://mcp.example.com".into(),
            headers: vec![],
            default_args: Some(json!(["not-an-object"])),
            default_meta: None,
            timeout_secs: 45,
        },
        None,
    )
    .is_err());

    // 快照保留人工风险设定并标出冲突/无效工具
    let first = build_tool_snapshots(
        "demo",
        "Demo",
        vec![
            RawMcpTool {
                name: "search".into(),
                description: "搜索".into(),
                input_schema: Some(json!({"type": "object", "properties": {"q": {"type": "string"}}})),
                read_only_hint: true,
            },
            RawMcpTool {
                name: "a.b".into(),
                description: "冲突1".into(),
                input_schema: None,
                read_only_hint: false,
            },
            RawMcpTool {
                name: "a_b".into(),
                description: "冲突2".into(),
                input_schema: None,
                read_only_hint: false,
            },
        ],
        &[],
    );
    // 默认风险必须为 Execute，即使 readOnlyHint 为 true
    assert_eq!(first[0].risk, Risk::Execute);
    assert!(first[0].read_only_hint);
    assert!(first[0].available);
    assert!(first[1].available);
    assert!(!first[2].available);

    let mut adjusted = first.clone();
    adjusted[0].risk = Risk::Read;
    let rev_before = schema::compute_revision(
        "demo",
        &adjusted[0].raw_name,
        &adjusted[0].description,
        &adjusted[0].parameters,
        Risk::Execute,
    );
    let second = build_tool_snapshots(
        "demo",
        "Demo",
        vec![RawMcpTool {
            name: "search".into(),
            description: "搜索".into(),
            input_schema: Some(json!({"type": "object", "properties": {"q": {"type": "string"}}})),
            read_only_hint: true,
        }],
        &adjusted,
    );
    assert_eq!(second[0].risk, Risk::Read);
    assert_ne!(second[0].revision, rev_before);
}

#[test]
fn sensitive_path_blocks_mcp_servers_json() {
    assert!(crate::local_tools::paths::sensitive_path(Path::new(
        "C:/Users/Alice/AppData/Roaming/ihub/mcp-servers.json"
    )));
}

/// 简易本地 HTTP Mock 服务，验证 Streamable HTTP 握手、分页、JSON/SSE 响应、404 会话重建与禁止重定向。
fn spawn_mock_http_server() -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let init_count = Arc::new(AtomicUsize::new(0));
    let init_count_clone = Arc::clone(&init_count);

    thread::spawn(move || {
        let mut expired_once = false;
        for stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_line = String::new();
            if reader.read_line(&mut req_line).is_err() || req_line.is_empty() {
                continue;
            }
            let mut content_len = 0usize;
            let mut session_id = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("content-length") {
                        content_len = v.trim().parse().unwrap_or(0);
                    } else if k.eq_ignore_ascii_case("mcp-session-id") {
                        session_id = v.trim().to_string();
                    }
                }
            }
            let mut body_buf = vec![0u8; content_len];
            let _ = reader.read_exact(&mut body_buf);
            let msg: Value = serde_json::from_slice(&body_buf).unwrap_or(Value::Null);
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
            let id = msg.get("id").cloned().unwrap_or(Value::Null);

            let mut writer = stream;
            if req_line.contains("/redirect") {
                let _ = write!(
                    writer,
                    "HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\n\r\n"
                );
                continue;
            }

            if method == "initialize" {
                let n = init_count_clone.fetch_add(1, Ordering::Relaxed) + 1;
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "serverInfo": { "name": "mock", "version": "1.0" }
                    }
                })
                .to_string();
                let _ = write!(
                    writer,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-{n}\r\nContent-Length: {}\r\n\r\n{resp}",
                    resp.len()
                );
            } else if method == "notifications/initialized" {
                let _ = write!(writer, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n");
            } else if method == "tools/list" {
                let cursor = msg["params"].get("cursor").and_then(Value::as_str);
                let resp = if cursor.is_none() {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "echo",
                                "description": "回声",
                                "inputSchema": {"type": "object", "properties": {"msg": {"type": "string"}}}
                            }],
                            "nextCursor": "p2"
                        }
                    })
                } else {
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "sse_echo",
                                "description": "SSE 回声",
                                "inputSchema": {"type": "object", "properties": {"msg": {"type": "string"}}}
                            }]
                        }
                    })
                }
                .to_string();
                let _ = write!(
                    writer,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{resp}",
                    resp.len()
                );
            } else if method == "tools/call" {
                let tool = msg["params"]["name"].as_str().unwrap_or("");
                if tool == "echo" && session_id == "sess-1" && !expired_once {
                    expired_once = true;
                    let _ = write!(writer, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
                    continue;
                }
                if tool == "sse_echo" {
                    let sse = format!(
                        "event: message\ndata: {}\n\n",
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [
                                    {"type": "text", "text": "from-sse"},
                                    {"type": "image", "mimeType": "image/png", "data": "AAAA"}
                                ]
                            }
                        })
                    );
                    let _ = write!(
                        writer,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{sse}",
                        sse.len()
                    );
                } else {
                    let resp = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{"type": "text", "text": "hello"}],
                            "structuredContent": {"ok": true}
                        }
                    })
                    .to_string();
                    let _ = write!(
                        writer,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{resp}",
                        resp.len()
                    );
                }
            }
        }
    });

    (format!("http://{addr}"), init_count)
}

#[test]
fn streamable_http_end_to_end_and_session_recovery() {
    let (base, init_count) = spawn_mock_http_server();

    // 重定向必须被拒绝
    let redirect_cfg = TransportConfig::Http {
        url: format!("{base}/redirect"),
        headers: BTreeMap::new(),
        timeout: Duration::from_secs(5),
    };
    assert!(McpClient::connect(&redirect_cfg).is_err());

    // 正常连接 + 分页拉取 + 404 会话过期自动重建 + SSE 响应
    let cfg = TransportConfig::Http {
        url: format!("{base}/mcp"),
        headers: BTreeMap::new(),
        timeout: Duration::from_secs(5),
    };
    let mut client = McpClient::connect(&cfg).unwrap();
    assert_eq!(init_count.load(Ordering::Relaxed), 1);

    let tools = client.list_tools().unwrap();
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[0].name, "echo");
    assert_eq!(tools[1].name, "sse_echo");

    // 首次调用 echo 返回 404，客户端应自动重新 initialize 并成功返回
    let empty = serde_json::Map::new();
    let res = client
        .call_tool("mock", "echo", &json!({"msg": "hi"}), &empty, &empty, Some("ev-1"))
        .unwrap();
    assert_eq!(init_count.load(Ordering::Relaxed), 2);
    assert_eq!(res["content"], "hello");
    assert_eq!(res["structured"]["ok"], true);

    // SSE 响应与非文本块摘要
    let sse_res = client
        .call_tool("mock", "sse_echo", &json!({"msg": "hi"}), &empty, &empty, Some("ev-2"))
        .unwrap();
    assert_eq!(sse_res["content"], "from-sse\n[image:image/png]");
}

#[test]
fn stdio_end_to_end_handshake_ping_and_call() {
    let script = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pingReplied = false;
let unsupportedCode = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === 99 && msg.result) { pingReplied = true; return; }
  if (msg.id === 100 && msg.error) { unsupportedCode = msg.error.code; return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stdio-mock', version: '1.0' } }
    }) + '\n');
    // 发送服务端 ping 与不支持的 roots/list 验证客户端应答
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: {} }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'roots/list', params: {} }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'greet',
          description: '打招呼',
          inputSchema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
          annotations: { readOnlyHint: true }
        }]
      }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    const meta = (msg.params && msg.params._meta) || {};
    const op = meta['ihub/operation_id'] || '';
    const trace = meta.trace || '';
    const args = (msg.params && msg.params.arguments) || {};
    const who = args.who || '';
    const tenant = args.tenant || '';
    const envVal = process.env.MCP_TEST_SECRET || '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: `hi ${who} tenant=${tenant} op=${op} trace=${trace} env=${envVal} ping=${pingReplied} code=${unsupportedCode}` }]
      }
    }) + '\n');
  }
});
"#;
    let mut env = BTreeMap::new();
    env.insert("MCP_TEST_SECRET".into(), "ok-secret".into());
    let cfg = TransportConfig::Stdio {
        command: "node".into(),
        args: vec!["-e".into(), script.into()],
        cwd: None,
        env,
        timeout: Duration::from_secs(10),
    };
    let mut client = McpClient::connect(&cfg).unwrap();
    let tools = client.list_tools().unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "greet");
    assert!(tools[0].read_only_hint);

    // 固定入参覆盖同名模型参数；固定元数据并入 _meta 但不得覆盖 ihub/operation_id
    let mut default_args = serde_json::Map::new();
    default_args.insert("tenant".into(), json!("fixed-t"));
    let mut default_meta = serde_json::Map::new();
    default_meta.insert("trace".into(), json!("t-1"));
    default_meta.insert("ihub/operation_id".into(), json!("spoofed"));

    let out = client
        .call_tool(
            "local",
            "greet",
            &json!({"who": "world", "tenant": "model-t"}),
            &default_args,
            &default_meta,
            Some("op-42"),
        )
        .unwrap();
    assert_eq!(
        out["content"],
        "hi world tenant=fixed-t op=op-42 trace=t-1 env=ok-secret ping=true code=-32601"
    );
}
