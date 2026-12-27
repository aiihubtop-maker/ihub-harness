use super::commands::{self, Capabilities};
use super::environment;
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use serde_json::Value;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

static TEST_LOCK: StdMutex<()> = StdMutex::new(());

fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

struct CleanupGuard;

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        commands::cleanup();
    }
}

fn risk_name(risk: Risk) -> &'static str {
    match risk {
        Risk::Read => "read",
        Risk::Write => "write",
        Risk::Execute => "execute",
    }
}

fn make_call(name: &str, arguments: Value, root: &Path, full: bool) -> Call {
    let workspace = normalize(&root.canonicalize().unwrap_or_else(|_| root.to_path_buf()));
    Call {
        name: name.to_owned(),
        arguments,
        mode: if full {
            "full_access".to_owned()
        } else {
            "auto_review".to_owned()
        },
        workspace,
        revision: None,
        tool_call_id: None,
        event_id: None,
        manifest_digest: None,
        risk: None,
    }
}

fn run_tool_with(tools: &[Tool], name: &str, root: &Path, args: Value, full: bool) -> Result<Value> {
    let tool = tools
        .iter()
        .find(|tool| tool.name == name)
        .unwrap_or_else(|| panic!("工具未注册：{name}"));
    let mut call = make_call(name, args, root, full);
    call.revision = Some(tool.revision.to_owned());
    call.tool_call_id = Some("call_test".into());
    call.manifest_digest = Some("sha256:test".into());
    call.risk = Some(risk_name(tool.risk).to_owned());
    let ctx = Context {
        root,
        path: None,
        call: &call,
        full,
        before: None,
    };
    (tool.execute)(&ctx)
}

fn run_cmd_tool(name: &str, root: &Path, args: Value, full: bool) -> Result<Value> {
    run_tool_with(&commands::tools(), name, root, args, full)
}

fn run_env_tool(root: &Path, args: Value) -> Result<Value> {
    run_tool_with(&environment::tools(), "get_environment", root, args, false)
}

fn get_output(root: &Path, id: &Value, extra: Value, full: bool) -> Result<Value> {
    let mut args = json!({"command_id": id});
    if let Some(map) = extra.as_object() {
        for (key, value) in map {
            args[key] = value.clone();
        }
    }
    run_cmd_tool("get_command_output", root, args, full)
}

fn wait_exit(root: &Path, id: &Value, full: bool, timeout_ms: u64) -> Value {
    let start = Instant::now();
    loop {
        let data = get_output(root, id, json!({"wait_ms": 500}), full)
            .unwrap_or_else(|error| panic!("查询命令输出失败：{error}"));
        if data["status"] != "running" {
            return data;
        }
        if start.elapsed() > Duration::from_millis(timeout_ms) {
            panic!("等待命令结束超时：{data}");
        }
    }
}

/// 前台等待窗口结束后仍在运行的句柄，继续轮询到终态。
fn ensure_done(root: &Path, data: Value, full: bool) -> Value {
    if data["status"] == "running" {
        let id = data["command_id"].clone();
        wait_exit(root, &id, full, 20_000)
    } else {
        data
    }
}

#[test]
fn command_and_environment_tool_definitions_are_strict() {
    let mut tools = commands::tools();
    tools.extend(environment::tools());
    let mut names: Vec<&str> = tools.iter().map(|tool| tool.name).collect();
    names.sort();
    assert_eq!(
        names,
        vec![
            "execute_cmd",
            "execute_command",
            "execute_powershell",
            "get_command_output",
            "get_environment",
            "stop_command"
        ]
    );

    let find = |name: &str| -> &Tool { tools.iter().find(|tool| tool.name == name).unwrap() };

    let general = find("execute_command");
    assert_eq!(general.revision, "2");
    assert_eq!(general.risk, Risk::Execute);
    assert_eq!(general.supported_modes.len(), 3);
    assert_eq!(general.parameters["required"], json!(["command"]));
    assert_eq!(general.parameters["properties"]["shell"]["enum"], json!(["powershell", "cmd"]));
    assert_eq!(general.parameters["properties"]["timeout_ms"]["minimum"], 1);
    assert_eq!(general.parameters["properties"]["timeout_ms"]["maximum"], 120000);
    assert_eq!(general.parameters["properties"]["timeout_ms"]["default"], 120000);
    assert_eq!(general.parameters["properties"]["background"]["default"], true);

    for (name, args) in [
        ("execute_powershell", json!({"command": "Write-Output ok"})),
        ("execute_cmd", json!({"command": "echo ok"})),
    ] {
        let tool = find(name);
        assert_eq!(tool.revision, "1", "{name}");
        assert_eq!(tool.risk, Risk::Execute, "{name}");
        assert_eq!(tool.supported_modes, ["full_access"], "{name}");
        assert_eq!(tool.parameters["required"], json!(["command"]), "{name}");
        assert!(tool.parameters["properties"].get("shell").is_none(), "{name}");
        assert_eq!(tool.parameters["properties"]["timeout_ms"]["default"], 30000, "{name}");
        assert_eq!(tool.parameters["properties"]["background"]["default"], false, "{name}");
        let err = run_cmd_tool(name, &std::env::temp_dir(), args, false).unwrap_err();
        assert!(err.contains("完全访问"), "{name}: {err}");
    }

    let output = find("get_command_output");
    assert_eq!(output.revision, "2");
    assert_eq!(output.risk, Risk::Read);
    assert_eq!(output.supported_modes.len(), 3);
    assert_eq!(output.parameters["required"], json!(["command_id"]));
    assert_eq!(output.parameters["properties"]["limit_bytes"]["maximum"], 16000);
    assert_eq!(output.parameters["properties"]["limit_bytes"]["default"], 16000);
    assert_eq!(output.parameters["properties"]["wait_ms"]["maximum"], 2000);
    assert_eq!(output.parameters["properties"]["wait_ms"]["default"], 0);

    let stop = find("stop_command");
    assert_eq!(stop.revision, "2");
    assert_eq!(stop.risk, Risk::Execute);
    assert_eq!(stop.supported_modes.len(), 3);
    assert_eq!(stop.parameters["required"], json!(["command_id"]));

    let env = find("get_environment");
    assert_eq!(env.revision, "1");
    assert_eq!(env.risk, Risk::Read);
    assert_eq!(env.supported_modes.len(), 3);
    assert_eq!(env.parameters["required"], json!([]));
    assert_eq!(env.parameters["properties"]["sections"]["items"]["enum"], json!(["os", "shells", "runtimes"]));
    assert_eq!(env.parameters["properties"]["runtimes"]["items"]["enum"], json!(["git", "node", "python", "go", "rust"]));

    for tool in &tools {
        assert!(!tool.description.is_empty(), "{}", tool.name);
        assert_eq!(tool.execution, "desktop", "{}", tool.name);
        assert_eq!(tool.path_rule, PathRule::None, "{}", tool.name);
        let schema = &tool.parameters;
        assert_eq!(schema["type"], "object", "{}", tool.name);
        assert_eq!(schema["additionalProperties"], false, "{}", tool.name);
        assert!(schema["required"].is_array(), "{}", tool.name);
        assert!(schema["properties"].is_object(), "{}", tool.name);
    }

    let dir = tempfile::tempdir().unwrap();
    // 未知字段由执行函数再次拒绝，不依赖上层 Schema 校验。
    for (name, args, full) in [
        (
            "execute_command",
            json!({"command": "pwd", "unknown_field": true}),
            false,
        ),
        (
            "execute_powershell",
            json!({"command": "Write-Output ok", "unknown_field": true}),
            true,
        ),
        (
            "execute_cmd",
            json!({"command": "echo ok", "unknown_field": true}),
            true,
        ),
        (
            "get_command_output",
            json!({"command_id": "missing", "unknown_field": true}),
            false,
        ),
        (
            "stop_command",
            json!({"command_id": "missing", "unknown_field": true}),
            false,
        ),
    ] {
        let error = run_cmd_tool(name, dir.path(), args, full).unwrap_err();
        assert!(error.contains("未知参数"), "{name}: {error}");
    }
    let error = run_env_tool(dir.path(), json!({"unknown_field": true})).unwrap_err();
    assert!(error.contains("未知参数"), "{error}");
    // 专用入口不接受 shell 或可执行文件路径。
    for extra in [json!({"shell": "cmd"}), json!({"executable": "cmd.exe"})] {
        let mut args = json!({"command": "echo ok"});
        if let Some(map) = extra.as_object() {
            for (key, value) in map {
                args[key] = value.clone();
            }
        }
        let error = run_cmd_tool("execute_cmd", dir.path(), args, true).unwrap_err();
        assert!(error.contains("未知参数"), "{error}");
    }
    // 参数范围在语义层重复校验。
    for args in [
        json!({"command": "pwd", "timeout_ms": 0}),
        json!({"command": "pwd", "timeout_ms": 120001}),
        json!({"command": "pwd", "shell": "bash"}),
    ] {
        assert!(run_cmd_tool("execute_command", dir.path(), args, false).is_err());
    }
    for args in [
        json!({"command_id": "missing", "limit_bytes": 0}),
        json!({"command_id": "missing", "limit_bytes": 16001}),
        json!({"command_id": "missing", "wait_ms": 2001}),
        json!({"command_id": "missing", "cursor": "abc"}),
    ] {
        assert!(run_cmd_tool("get_command_output", dir.path(), args, false).is_err());
    }
}

#[test]
fn handles_are_bound_to_workspace_and_scope() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let job = run_cmd_tool("execute_command", dir.path(), json!({"command": "pwd"}), false).unwrap();
    assert_eq!(job["status"], "exited");
    assert_eq!(job["exit_code"], 0);
    let id = job["command_id"].clone();

    let expected = normalize(&dir.path().canonicalize().unwrap()).to_ascii_lowercase();
    let pwd_text = job["output"].as_str().unwrap().to_ascii_lowercase();
    assert!(pwd_text.contains(&expected), "{job}");

    for (name, args, full, root) in [
        ("get_command_output", json!({"command_id": id}), false, other.path()),
        ("stop_command", json!({"command_id": id}), false, other.path()),
        ("get_command_output", json!({"command_id": id}), true, dir.path()),
        ("stop_command", json!({"command_id": id}), true, dir.path()),
    ] {
        let error = run_cmd_tool(name, root, args, full).unwrap_err();
        assert!(
            error.contains("过期") || error.contains("不匹配"),
            "{name}: {error}"
        );
    }

    // 未知句柄与裸 PID 都不能操作进程。
    let pid = std::process::id().to_string();
    for handle in ["no-such-handle".to_owned(), pid] {
        let error = run_cmd_tool(
            "stop_command",
            dir.path(),
            json!({"command_id": handle}),
            false,
        )
        .unwrap_err();
        assert!(
            error.contains("过期") || error.contains("不匹配"),
            "{error}"
        );
    }

    // 受限模式只支持内建 pwd 或 ls，拒绝解释器、附加参数、管道、重定向。
    for args in [
        json!({"command": "pwd", "shell": "powershell"}),
        json!({"command": "pwd", "shell": "cmd"}),
        json!({"command": "pwd -x"}),
        json!({"command": "pwd; ls"}),
        json!({"command": "ls | more"}),
        json!({"command": "ls > out.txt"}),
        json!({"command": "ls && pwd"}),
    ] {
        assert!(
            run_cmd_tool("execute_command", dir.path(), args.clone(), false).is_err(),
            "{args}"
        );
    }

    let ls = run_cmd_tool("execute_command", dir.path(), json!({"command": "ls"}), false).unwrap();
    assert_eq!(ls["status"], "exited");
    assert_eq!(ls["exit_code"], 0);
    assert!(ls["output"].as_str().unwrap().contains("entries"), "{ls}");

    // 受限模式 cwd 仅允许工作区内相对路径。
    let sub = dir.path().join("sub");
    fs::create_dir(&sub).unwrap();
    let sub_job = run_cmd_tool(
        "execute_command",
        dir.path(),
        json!({"command": "pwd", "cwd": "sub"}),
        false,
    )
    .unwrap();
    let sub_expected = normalize(&sub.canonicalize().unwrap()).to_ascii_lowercase();
    assert!(sub_job["output"]
        .as_str()
        .unwrap()
        .to_ascii_lowercase()
        .contains(&sub_expected));
    let absolute = normalize(&sub.canonicalize().unwrap());
    assert!(run_cmd_tool(
        "execute_command",
        dir.path(),
        json!({"command": "pwd", "cwd": absolute}),
        false
    )
    .is_err());
}

#[test]
fn interpreter_switches_and_output_query_gates_cannot_be_bypassed() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let cmd_only = Capabilities {
        output_query: true,
        powershell: false,
        cmd: true,
    };
    let ps_only = Capabilities {
        output_query: true,
        powershell: true,
        cmd: false,
    };
    let none = Capabilities {
        output_query: true,
        powershell: false,
        cmd: false,
    };
    let general = |args: Value| make_call("execute_command", args, dir.path(), true);

    // 仅关闭 PowerShell：默认解释器与显式 PowerShell 都被拒绝。
    let error = commands::execute_general_with_caps(
        dir.path(),
        &general(json!({"command": "echo hi"})),
        true,
        cmd_only,
    )
    .unwrap_err();
    assert!(error.contains("PowerShell") && error.contains("未启用"), "{error}");
    let error = commands::execute_general_with_caps(
        dir.path(),
        &general(json!({"command": "echo hi", "shell": "powershell"})),
        true,
        cmd_only,
    )
    .unwrap_err();
    assert!(error.contains("未启用"), "{error}");
    // 显式选择仍启用的 CMD 可以使用。
    let data = commands::execute_general_with_caps(
        dir.path(),
        &general(json!({"command": "echo ok", "shell": "cmd", "background": false})),
        true,
        cmd_only,
    )
    .unwrap();
    let data = ensure_done(dir.path(), data, true);
    assert_eq!(data["exit_code"], 0, "{data}");
    assert!(data["output"].as_str().unwrap().contains("ok"), "{data}");

    // 仅关闭 CMD：通用入口不能显式选择 CMD。
    let error = commands::execute_general_with_caps(
        dir.path(),
        &general(json!({"command": "echo hi", "shell": "cmd"})),
        true,
        ps_only,
    )
    .unwrap_err();
    assert!(error.contains("CMD") && error.contains("未启用"), "{error}");

    // 两个解释器都关闭：完全访问下不提供通用 Shell 能力。
    for args in [
        json!({"command": "echo hi"}),
        json!({"command": "echo hi", "shell": "cmd"}),
        json!({"command": "echo hi", "shell": "powershell"}),
    ] {
        let error = commands::execute_general_with_caps(
            dir.path(),
            &general(args),
            true,
            none,
        )
        .unwrap_err();
        assert!(error.contains("未启用任何解释器"), "{error}");
    }

    // 专用入口同样受自身解释器开关约束。
    let ps_call = make_call("execute_powershell", json!({"command": "Write-Output ok"}), dir.path(), true);
    let error = commands::execute_dedicated_with_caps(
        dir.path(),
        &ps_call,
        true,
        commands::Shell::PowerShell,
        cmd_only,
    )
    .unwrap_err();
    assert!(error.contains("未启用"), "{error}");
    let cmd_call = make_call("execute_cmd", json!({"command": "echo ok"}), dir.path(), true);
    let error = commands::execute_dedicated_with_caps(
        dir.path(),
        &cmd_call,
        true,
        commands::Shell::Cmd,
        ps_only,
    )
    .unwrap_err();
    assert!(error.contains("未启用"), "{error}");

    // 受限模式内建 pwd/ls 不启动解释器，不受解释器开关影响。
    let restricted = make_call("execute_command", json!({"command": "pwd"}), dir.path(), false);
    let data = commands::execute_general_with_caps(dir.path(), &restricted, false, none).unwrap();
    assert_eq!(data["exit_code"], 0);

    // 输出查询关闭：拒绝启动可能遗留不可查询句柄的外部命令并提示开启。
    let no_query = Capabilities {
        output_query: false,
        powershell: true,
        cmd: true,
    };
    let error = commands::execute_general_with_caps(
        dir.path(),
        &general(json!({"command": "echo hi"})),
        true,
        no_query,
    )
    .unwrap_err();
    assert!(error.contains("输出查询") && error.contains("get_command_output"), "{error}");
    let error = commands::execute_dedicated_with_caps(
        dir.path(),
        &ps_call,
        true,
        commands::Shell::PowerShell,
        no_query,
    )
    .unwrap_err();
    assert!(error.contains("输出查询"), "{error}");
    let error = commands::execute_dedicated_with_caps(
        dir.path(),
        &cmd_call,
        true,
        commands::Shell::Cmd,
        no_query,
    )
    .unwrap_err();
    assert!(error.contains("输出查询"), "{error}");
    let restricted = make_call("execute_command", json!({"command": "pwd"}), dir.path(), false);
    let data = commands::execute_general_with_caps(dir.path(), &restricted, false, no_query).unwrap();
    assert_eq!(data["exit_code"], 0);
}

#[test]
#[cfg(windows)]
fn powershell_pipeline_quotes_multiline_and_exit_codes() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();

    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "$items = 1..3\n$items | ForEach-Object { $_ * 2 } | ForEach-Object { \"值:$_\" }"}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["status"], "exited", "{data}");
    assert_eq!(data["exit_code"], 0, "{data}");
    let output = data["output"].as_str().unwrap();
    assert!(
        output.contains("值:2") && output.contains("值:4") && output.contains("值:6"),
        "{output}"
    );

    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "Write-Output '带引号\"文本\" 和 空格'"}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["exit_code"], 0);
    assert!(
        data["output"].as_str().unwrap().contains("带引号\"文本\" 和 空格"),
        "{data}"
    );

    // 非零退出如实返回，不自动切换解释器重跑。
    let data = ensure_done(
        dir.path(),
        run_cmd_tool("execute_powershell", dir.path(), json!({"command": "exit 7"}), true).unwrap(),
        true,
    );
    assert_eq!(data["status"], "exited");
    assert_eq!(data["exit_code"], 7);
    assert!(!data["output"].as_str().unwrap().contains("CMD"));
}

#[test]
#[cfg(windows)]
fn powershell_utf8_and_undecodable_output_marker() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "Write-Output '中文输出 ✓'"}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["exit_code"], 0, "{data}");
    assert_eq!(data["output_lossy"], false, "{data}");
    assert!(data["output"].as_str().unwrap().contains("中文输出 ✓"), "{data}");
    assert_eq!(data["output_encoding"], "utf-8");

    // 外部程序输出非法 UTF-8 字节时显式标记，不能静默吞掉。
    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "$s=[Console]::OpenStandardOutput(); $b=[byte[]]@(0xC3,0x28); $s.Write($b,0,2); $s.Flush()"}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["exit_code"], 0, "{data}");
    assert_eq!(data["output_lossy"], true, "{data}");
    assert!(data["output"].as_str().unwrap().contains('\u{FFFD}'), "{data}");
}

#[test]
#[cfg(windows)]
fn cmd_builtins_chinese_space_cwd_redirect_and_exit_code() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let special = dir.path().join("中文 目录 (测试)");
    fs::create_dir(&special).unwrap();
    fs::write(special.join("说明 文件.txt"), "ok").unwrap();
    let cwd = normalize(&special.canonicalize().unwrap());

    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_cmd",
            dir.path(),
            json!({"command": "echo hello & set /a 2+3", "cwd": cwd}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["exit_code"], 0, "{data}");
    let output = data["output"].as_str().unwrap();
    assert!(output.contains("hello") && output.contains('5'), "{output}");

    // 中文、空格、括号目录通过进程 API 设置，不拼接进命令；输出按代码页解码。
    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_cmd",
            dir.path(),
            json!({"command": "dir /b", "cwd": cwd}),
            true,
        )
        .unwrap(),
        true,
    );
    let output = data["output"].as_str().unwrap();
    assert!(output.contains("说明 文件.txt"), "{output}");
    assert!(data["output_encoding"].as_str().unwrap().starts_with("cp"), "{data}");

    let data = ensure_done(
        dir.path(),
        run_cmd_tool("execute_cmd", dir.path(), json!({"command": "cd", "cwd": cwd}), true).unwrap(),
        true,
    );
    let output = data["output"].as_str().unwrap().replace('/', "\\").to_ascii_lowercase();
    assert!(output.contains("中文 目录 (测试)"), "{output}");

    // 保留用户提供的管道与重定向语义。
    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_cmd",
            dir.path(),
            json!({"command": "echo pipe-ok | findstr pipe-ok", "cwd": cwd}),
            true,
        )
        .unwrap(),
        true,
    );
    assert!(data["output"].as_str().unwrap().contains("pipe-ok"), "{data}");

    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_cmd",
            dir.path(),
            json!({"command": "echo redirected > out.txt", "cwd": cwd}),
            true,
        )
        .unwrap(),
        true,
    );
    assert_eq!(data["exit_code"], 0, "{data}");
    assert_eq!(
        fs::read_to_string(special.join("out.txt")).unwrap().trim(),
        "redirected"
    );

    let data = ensure_done(
        dir.path(),
        run_cmd_tool("execute_cmd", dir.path(), json!({"command": "exit /b 9"}), true).unwrap(),
        true,
    );
    assert_eq!(data["status"], "exited");
    assert_eq!(data["exit_code"], 9);
}

#[test]
#[cfg(windows)]
fn timeout_foreground_background_and_concurrency_limit() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();

    let start = Instant::now();
    let data = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({"command": "Start-Sleep -Seconds 10", "timeout_ms": 300}),
        true,
    )
    .unwrap();
    assert_eq!(data["status"], "timeout", "{data}");
    assert!(start.elapsed() < Duration::from_secs(5), "超时未及时生效");

    let data = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "Write-Output 'general-ok'"}),
            true,
        )
        .unwrap(),
        true,
    );
    assert!(data["output"].as_str().unwrap().contains("general-ok"), "{data}");

    let job = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({"command": "Start-Sleep -Seconds 10", "timeout_ms": 120000, "background": true}),
        true,
    )
    .unwrap();
    assert_eq!(job["status"], "running", "{job}");
    let id = job["command_id"].clone();
    let stopped = run_cmd_tool("stop_command", dir.path(), json!({"command_id": id}), true).unwrap();
    assert_eq!(stopped["status"], "stopped", "{stopped}");

    // 并发最多 4 个；带重试避免与既有模块中单条命令用例短暂竞争额度。
    let deadline = Instant::now() + Duration::from_secs(15);
    let ids: Vec<Value> = loop {
        let mut started = Vec::new();
        let mut contended = false;
        for _ in 0..4 {
            match run_cmd_tool(
                "execute_powershell",
                dir.path(),
                json!({"command": "Start-Sleep -Seconds 2", "background": true}),
                true,
            ) {
                Ok(value) => started.push(value["command_id"].clone()),
                Err(error) if error.contains("最多同时运行") => {
                    contended = true;
                    break;
                }
                Err(error) => panic!("启动并发测试命令失败：{error}"),
            }
        }
        if !contended && started.len() == 4 {
            break started;
        }
        for id in &started {
            let _ = run_cmd_tool("stop_command", dir.path(), json!({"command_id": id}), true);
        }
        if Instant::now() >= deadline {
            panic!("无法获得 4 个并发额度");
        }
        std::thread::sleep(Duration::from_millis(150));
    };
    let error = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({"command": "echo overflow", "background": true}),
        true,
    )
    .unwrap_err();
    assert!(error.contains("最多同时运行 4 条"), "{error}");
    for id in &ids {
        let stopped = run_cmd_tool("stop_command", dir.path(), json!({"command_id": id}), true).unwrap();
        assert_eq!(stopped["status"], "stopped", "{stopped}");
    }
}

#[test]
#[cfg(windows)]
fn general_entry_defaults_background_and_supports_shell_selection() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();

    let job = run_cmd_tool(
        "execute_command",
        dir.path(),
        json!({"command": "Write-Output 'general-ok'"}),
        true,
    )
    .unwrap();
    assert!(job["command_id"].as_str().is_some(), "{job}");
    assert!(
        job["status"] == "running" || job["status"] == "exited",
        "{job}"
    );
    let id = job["command_id"].clone();
    let done = ensure_done(dir.path(), job, true);
    assert_eq!(done["exit_code"], 0, "{done}");
    assert!(done["output"].as_str().unwrap().contains("general-ok"), "{done}");
    let _ = id;

    let job = run_cmd_tool(
        "execute_command",
        dir.path(),
        json!({"command": "echo shell-cmd", "shell": "cmd", "background": false}),
        true,
    )
    .unwrap();
    let done = ensure_done(dir.path(), job, true);
    assert_eq!(done["exit_code"], 0, "{done}");
    assert!(done["output"].as_str().unwrap().contains("shell-cmd"), "{done}");

    for command in ["", "   ", "\n\t"] {
        assert!(run_cmd_tool("execute_command", dir.path(), json!({"command": command}), false).is_err());
    }
    let too_long = "x".repeat(4097);
    assert!(run_cmd_tool("execute_command", dir.path(), json!({"command": too_long}), false).is_err());
}

#[test]
#[cfg(windows)]
fn output_cursor_pagination_gap_and_utf8_boundaries() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();

    let job = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({"command": "1..4000 | ForEach-Object { '中文输出-0123456789' }", "background": true}),
        true,
    )
    .unwrap();
    let id = job["command_id"].clone();
    let done = wait_exit(dir.path(), &id, true, 40_000);
    assert_eq!(done["status"], "exited", "{done}");
    assert_eq!(done["exit_code"], 0, "{done}");

    // 无游标兼容旧查询，返回最近一页。
    let latest = run_cmd_tool("get_command_output", dir.path(), json!({"command_id": id}), true).unwrap();
    let latest_text = latest["output"].as_str().unwrap();
    assert!(!latest_text.is_empty(), "{latest}");
    assert!(!latest_text.contains('\u{FFFD}'), "输出不得乱码");
    assert!(latest_text.len() <= 16000, "{}", latest_text.len());
    assert_eq!(latest["truncated"], true, "{latest}");

    // 从头读取时旧数据已淘汰，显式返回缺口与最早可读偏移。
    let first = run_cmd_tool(
        "get_command_output",
        dir.path(),
        json!({"command_id": id, "cursor": "0", "limit_bytes": 16000}),
        true,
    )
    .unwrap();
    let earliest: u64 = first["earliest_cursor"].as_str().unwrap().parse().unwrap();
    assert!(earliest > 0, "{first}");
    assert_eq!(first["gap_bytes"].as_u64().unwrap(), earliest, "{first}");
    assert_eq!(first["truncated"], true, "{first}");
    assert_eq!(first["has_more"], true, "{first}");
    let first_page = first["output"].as_str().unwrap();
    assert!(!first_page.is_empty() && first_page.len() <= 16000);
    assert!(!first_page.contains('\u{FFFD}'), "分页不得损坏 UTF-8 字符");

    // 重复查询不消费数据。
    let repeat = run_cmd_tool(
        "get_command_output",
        dir.path(),
        json!({"command_id": id, "cursor": "0", "limit_bytes": 16000}),
        true,
    )
    .unwrap();
    assert_eq!(repeat["output"], first["output"]);
    assert_eq!(repeat["next_cursor"], first["next_cursor"]);

    // 按 next_cursor 连续翻页，拼出完整保留窗口且不切断字符。
    let mut collected = first_page.to_owned();
    let mut cursor = first["next_cursor"].as_str().unwrap().to_owned();
    for _ in 0..8 {
        let page = run_cmd_tool(
            "get_command_output",
            dir.path(),
            json!({"command_id": id, "cursor": cursor, "limit_bytes": 16000}),
            true,
        )
        .unwrap();
        assert_eq!(page["gap_bytes"], 0, "{page}");
        let text = page["output"].as_str().unwrap();
        assert!(!text.contains('\u{FFFD}'), "分页不得损坏 UTF-8 字符");
        assert!(text.len() <= 16000);
        collected.push_str(text);
        if page["has_more"] == false {
            break;
        }
        let next = page["next_cursor"].as_str().unwrap().to_owned();
        assert_ne!(next, cursor, "游标必须前进");
        cursor = next;
    }
    assert!(
        collected.len() >= 40_000 && collected.len() <= 64 * 1024,
        "保留窗口大小异常：{}",
        collected.len()
    );

    // 小输出：偏移 0 从头读取，读完没有更多；游标必须落在 UTF-8 字符边界。
    let small = ensure_done(
        dir.path(),
        run_cmd_tool(
            "execute_powershell",
            dir.path(),
            json!({"command": "Write-Output '中文'; Write-Output 'tail'"}),
            true,
        )
        .unwrap(),
        true,
    );
    let small_id = small["command_id"].clone();
    let page = run_cmd_tool(
        "get_command_output",
        dir.path(),
        json!({"command_id": small_id, "cursor": "0"}),
        true,
    )
    .unwrap();
    assert_eq!(page["gap_bytes"], 0, "{page}");
    assert_eq!(page["has_more"], false, "{page}");
    assert_eq!(page["truncated"], false, "{page}");
    let small_text = page["output"].as_str().unwrap();
    assert!(small_text.contains("中文"), "{page}");
    // 构造落在多字节字符中间的游标，验证分片不切断字符。
    let boundary_cursor = (small_text.find('中').unwrap() + 1).to_string();
    let error = run_cmd_tool(
        "get_command_output",
        dir.path(),
        json!({"command_id": small_id, "cursor": boundary_cursor}),
        true,
    )
    .unwrap_err();
    assert!(error.contains("字符边界"), "{error}");
    let error = run_cmd_tool(
        "get_command_output",
        dir.path(),
        json!({"command_id": small_id, "cursor": "999999"}),
        true,
    )
    .unwrap_err();
    assert!(error.contains("游标"), "{error}");
}

#[test]
#[cfg(windows)]
fn job_object_stops_process_tree_and_keeps_tail_output() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let job = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({
            "command": r#"$p = Start-Process -FilePath "$env:SystemRoot\System32\PING.EXE" -ArgumentList '-n','30','127.0.0.1' -WindowStyle Hidden -PassThru; Write-Output "CHILD=$($p.Id)"; Start-Sleep -Seconds 30"#,
            "background": true,
            "timeout_ms": 120000
        }),
        true,
    )
    .unwrap();
    assert_eq!(job["status"], "running", "{job}");
    let id = job["command_id"].clone();

    let start = Instant::now();
    let child_pid: u32 = loop {
        let data = get_output(dir.path(), &id, json!({"wait_ms": 200}), true).unwrap();
        let text = data["output"].as_str().unwrap();
        let found = text
            .split_whitespace()
            .find_map(|token| token.strip_prefix("CHILD="))
            .and_then(|value| {
                value
                    .trim_matches(|c: char| !c.is_ascii_digit())
                    .parse::<u32>()
                    .ok()
            });
        if let Some(pid) = found {
            break pid;
        }
        assert!(start.elapsed() < Duration::from_secs(15), "未获取到子进程 PID：{text}");
    };
    assert!(process_alive(child_pid), "子进程应仍在运行");

    let stopped = run_cmd_tool("stop_command", dir.path(), json!({"command_id": id}), true).unwrap();
    assert_eq!(stopped["status"], "stopped", "{stopped}");
    assert!(
        stopped["output"].as_str().unwrap().contains("CHILD="),
        "停止后保留尾部输出：{stopped}"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while process_alive(child_pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(!process_alive(child_pid), "子进程应随进程树一并终止");

    // 重复停止返回已有终态。
    let again = run_cmd_tool("stop_command", dir.path(), json!({"command_id": id}), true).unwrap();
    assert_eq!(again["status"], "stopped", "{again}");

    // 已自然退出的任务停止时返回 exited，不改写为 stopped。
    let data = ensure_done(
        dir.path(),
        run_cmd_tool("execute_powershell", dir.path(), json!({"command": "Write-Output done"}), true)
            .unwrap(),
        true,
    );
    let done_id = data["command_id"].clone();
    let stop_done =
        run_cmd_tool("stop_command", dir.path(), json!({"command_id": done_id}), true).unwrap();
    assert_eq!(stop_done["status"], "exited", "{stop_done}");
}

#[test]
#[cfg(windows)]
fn manual_stop_works_without_tool_switch() {
    let _guard = test_lock();
    let _cleanup = CleanupGuard;
    let dir = tempfile::tempdir().unwrap();
    let job = run_cmd_tool(
        "execute_powershell",
        dir.path(),
        json!({"command": "Start-Sleep -Seconds 10", "background": true}),
        true,
    )
    .unwrap();
    let id = job["command_id"].as_str().unwrap().to_owned();
    let stopped = commands::manual_stop(dir.path(), true, &id).unwrap();
    assert_eq!(stopped["status"], "stopped", "{stopped}");
    let other = tempfile::tempdir().unwrap();
    assert!(commands::manual_stop(other.path(), true, &id).is_err());
}

#[test]
fn environment_whitelist_hides_secrets_and_rejects_unknowns() {
    let _guard = test_lock();
    let dir = tempfile::tempdir().unwrap();
    let secret = "sk-IHUB-FAKE-SECRET-9f3a7c1d";
    env::set_var("IHUB_ENV_TEST_SECRET", secret);
    // 工作区中的同名可执行文件不得被探测执行，也不得出现在结果里。
    fs::write(dir.path().join("git.exe"), b"not a real executable").unwrap();

    let data = run_env_tool(
        dir.path(),
        json!({
            "sections": ["os", "shells", "runtimes"],
            "runtimes": ["git", "node", "python", "go", "rust"]
        }),
    )
    .unwrap();
    let text = data.to_string();
    assert!(!text.contains(secret), "结果不得包含环境变量值");
    if let Ok(path) = env::var("PATH") {
        assert!(!text.contains(&path), "结果不得导出 PATH");
    }
    if let Ok(profile) = env::var("USERPROFILE") {
        assert!(!text.contains(&profile), "结果不得导出用户目录");
    }
    let root = normalize(&dir.path().canonicalize().unwrap());
    assert!(!text.contains(&root), "结果不得包含工作区安装路径");

    let expected_os = if cfg!(windows) { "Windows" } else { env::consts::OS };
    assert_eq!(data["os"]["name"], expected_os);
    assert!(data["os"]["version"].is_string() || data["os"]["version"].is_null());
    #[cfg(windows)]
    assert!(
        data["os"]["version"]
            .as_str()
            .map(|version| !version.is_empty())
            .unwrap_or(false),
        "Windows 应返回原生 OS 版本：{data}"
    );
    let arch = data["os"]["arch"].as_str().unwrap();
    assert!(matches!(arch, "x64" | "arm64" | "x86" | "arm"), "{arch}");
    #[cfg(windows)]
    {
        let shells = data["shells"].as_array().unwrap();
        assert!(shells.iter().any(|shell| shell == "powershell"), "{data}");
        assert!(shells.iter().any(|shell| shell == "cmd"), "{data}");
    }
    for name in ["git", "node", "python", "go", "rust"] {
        let item = &data["runtimes"][name];
        assert!(item.is_object(), "缺少运行时 {name}：{data}");
        assert!(
            item["available"].is_boolean() || item["available"].is_null(),
            "{item}"
        );
        assert!(item["version"].is_string() || item["version"].is_null(), "{item}");
    }

    // 默认分区只返回 os 与 shells。
    let default = run_env_tool(dir.path(), json!({})).unwrap();
    assert!(default.get("os").is_some(), "{default}");
    assert!(default.get("shells").is_some(), "{default}");
    assert!(default.get("runtimes").is_none(), "{default}");

    // 运行时过滤只返回请求的固定枚举项。
    let only = run_env_tool(
        dir.path(),
        json!({"sections": ["runtimes"], "runtimes": ["git", "node"]}),
    )
    .unwrap();
    assert!(only.get("os").is_none(), "{only}");
    let map = only["runtimes"].as_object().unwrap();
    assert_eq!(map.len(), 2, "{only}");
    assert!(map.contains_key("git") && map.contains_key("node"), "{only}");

    for args in [
        json!({"sections": ["env"]}),
        json!({"sections": []}),
        json!({"sections": ["os", "os"]}),
        json!({"runtimes": ["java"]}),
        json!({"runtimes": []}),
        json!({"sections": "os"}),
        json!({"runtimes": "git"}),
    ] {
        assert!(run_env_tool(dir.path(), args.clone()).is_err(), "{args}");
    }

    assert!(environment::is_within_workspace(
        &dir.path().join("bin").join("git.exe"),
        dir.path()
    ));
    let other = tempfile::tempdir().unwrap();
    assert!(!environment::is_within_workspace(
        &other.path().join("git.exe"),
        dir.path()
    ));
    env::remove_var("IHUB_ENV_TEST_SECRET");
}

#[cfg(windows)]
fn process_alive(process_id: u32) -> bool {
    use std::os::windows::process::CommandExt;
    let root = env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("C:\\Windows"));
    let exe = root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let script = format!(
        "if (Get-Process -Id {process_id} -ErrorAction SilentlyContinue) {{ exit 0 }} else {{ exit 1 }}"
    );
    match std::process::Command::new(exe)
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(0x0800_0000)
        .status()
    {
        Ok(status) => status.success(),
        Err(_) => false,
    }
}
