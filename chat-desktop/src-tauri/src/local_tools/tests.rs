use super::*;
use std::cell::Cell;
use std::sync::atomic::{AtomicUsize, Ordering};

static CALL_SEQ: AtomicUsize = AtomicUsize::new(0);

/// v2 调用标识必须唯一：文件变更工具按 operation_id 幂等，
/// 同一标识配不同参数会被拒绝，真实事件每条都带独立 event_id。
fn unique_call_id() -> String {
    format!("test_call_{}", CALL_SEQ.fetch_add(1, Ordering::Relaxed))
}

fn all_tools() -> Vec<String> {
    registry::tools()
        .into_iter()
        .map(|tool| tool.name.to_owned())
        .collect()
}

fn home_of(path: &Path) -> String {
    normalize(&path.canonicalize().unwrap())
}

/// 现有受限模式用例保留原调用方式：活动模式取调用自带模式，测试默认目录取允许工作区。
fn run(s: &Settings, call: Call, confirm: fn(&str) -> bool) -> Result<Value> {
    let active = AccessMode::parse(&call.mode)?;
    let home = s.roots.first().cloned().unwrap_or_default();
    let log = tempfile::tempdir().map_err(err)?;
    mutations::with_operation_log(log.path(), || {
        run_with(s, call, active, || Ok(home), confirm)
    })
}

fn full_call(home: &str, name: &str, arguments: Value) -> Call {
    Call {
        workspace: home.to_owned(),
        mode: "full_access".into(),
        name: name.into(),
        arguments,
        revision: None,
        tool_call_id: None,
        event_id: None,
        manifest_digest: None,
        risk: None,
    }
}

fn scope(path: &Path) -> Settings {
    Settings {
        roots: vec![path
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .into()],
        tools: registry::tools()
            .into_iter()
            .map(|tool| tool.name.to_owned())
            .collect(),
        full_access: false,
    }
}
fn call(s: &Settings, name: &str, arguments: Value) -> Call {
    Call {
        workspace: s.roots[0].clone(),
        mode: "auto_review".into(),
        name: name.into(),
        arguments,
        revision: None,
        tool_call_id: None,
        event_id: None,
        manifest_digest: None,
        risk: None,
    }
}
fn v2(mut call: Call) -> Call {
    call.revision = registry::find(&call.name).map(|tool| tool.revision.to_owned());
    let id = unique_call_id();
    call.tool_call_id = Some(id.clone());
    call.event_id = Some(id);
    call.manifest_digest = Some("sha256:test".into());
    call
}

#[test]
fn files_require_consent_and_unique_match() {
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    let write = || {
        call(
            &s,
            "write_file",
            json!({"path":"hello.txt","content":"one two two"}),
        )
    };
    assert!(run(&s, write(), |_| false).is_err());
    assert!(!dir.path().join("hello.txt").exists());
    run(&s, write(), |_| true).unwrap();
    let edit = |old| {
        call(
            &s,
            "edit_file",
            json!({"path":"hello.txt","old_text":old,"new_text":"three"}),
        )
    };
    assert!(run(&s, edit("two"), |_| true).is_err());
    run(&s, edit("one"), |_| true).unwrap();
    let read = call(&s, "read_file", json!({"path":"hello.txt"}));
    assert_eq!(run(&s, read, |_| false).unwrap(), "three two two");
    let listing = run(&s, call(&s, "list_directory", json!({"path":"."})), |_| false).unwrap();
    assert_eq!(listing["entries"][0]["path"], "hello.txt");
    let found = run(
        &s,
        call(&s, "search_files", json!({"path":".","query":"hello"})),
        |_| false,
    )
    .unwrap();
    assert_eq!(found["entries"][0]["path"], "hello.txt");
    let hits = run(
        &s,
        call(&s, "search_content", json!({"path":".","query":"three"})),
        |_| false,
    )
    .unwrap();
    assert_eq!(hits["entries"][0]["path"], "hello.txt");
    assert_eq!(hits["entries"][0]["line"], 1);
}

#[test]
fn enforce_scope_and_settings() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = scope(dir.path());
    fs::write(dir.path().join(".env"), "test").unwrap();
    for path in ["../outside", ".env", "file:stream", r"\\server\root"] {
        assert!(run(&s, call(&s, "read_file", json!({"path":path})), |_| true).is_err());
    }
    let mut c = call(&s, "list_directory", json!({"path":"."}));
    c.mode = "full_access".into();
    assert!(run(&s, c, |_| true).is_err());
    s.tools.clear();
    assert!(
        run(&s, call(&s, "list_directory", json!({"path":"."})), |_| {
            true
        })
        .is_err()
    );
}

#[test]
fn restricted_commands_are_not_shell_expressions() {
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    let exec = |command| {
        run(
            &s,
            call(&s, "execute_command", json!({"command":command})),
            |_| true,
        )
    };
    assert!(exec("pwd; ls").is_err());
    let job = exec("pwd").unwrap();
    for name in ["get_command_output", "stop_command"] {
        let data = run(
            &s,
            call(&s, name, json!({"command_id":job["command_id"]})),
            |_| true,
        )
        .unwrap();
        assert_eq!(data["exit_code"], 0);
        assert!(!data["output"].as_str().unwrap().is_empty());
    }
}

#[test]
fn registry_exports_only_protocol_fields() {
    let tools = registry::tools();
    let names: Vec<&str> = tools.iter().map(|tool| tool.name).collect();
    for expected in [
        "list_directory",
        "read_file",
        "file_info",
        "search_files",
        "search_content",
        "write_file",
        "edit_file",
        "create_directory",
        "move_file",
        "delete_file",
        "apply_patch",
        "execute_command",
        "execute_powershell",
        "execute_cmd",
        "get_command_output",
        "stop_command",
        "get_environment",
    ] {
        assert!(names.contains(&expected), "缺少工具 {expected}");
    }
    assert_eq!(names.len(), 17);
    let modes = ["write_approval", "auto_review", "full_access"];
    for tool in &tools {
        assert!(!tool.name.is_empty() && tool.name.len() <= 64);
        assert!(tool
            .name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        assert!(!tool.description.is_empty());
        assert_eq!(tool.parameters["type"], "object");
        assert_eq!(tool.parameters["additionalProperties"], false);
        let required = tool.parameters["required"].as_array().unwrap();
        // get_environment 无必填参数，其余工具至少需要一个必填参数。
        if tool.name != "get_environment" {
            assert!(!required.is_empty(), "{}", tool.name);
        }
        for key in required {
            let key = key.as_str().unwrap();
            assert!(
                tool.parameters["properties"].get(key).is_some(),
                "{} 缺少属性 {key}",
                tool.name
            );
        }
        assert_eq!(tool.execution, "desktop");
        assert!((1..=64).contains(&tool.revision.len()));
        assert!(!tool.supported_modes.is_empty());
        assert!(tool.supported_modes.iter().all(|m| modes.contains(m)));
        let exported = serde_json::to_value(tool).unwrap();
        let mut keys: Vec<String> = exported.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "description",
                "execution",
                "name",
                "parameters",
                "revision",
                "risk",
                "supported_modes"
            ]
        );
    }
    let risk_of = |name: &str| tools.iter().find(|tool| tool.name == name).unwrap().risk;
    for name in [
        "write_file",
        "edit_file",
        "create_directory",
        "move_file",
        "delete_file",
        "apply_patch",
    ] {
        assert_eq!(risk_of(name), registry::Risk::Write, "{name}");
    }
    for name in [
        "execute_command",
        "execute_powershell",
        "execute_cmd",
        "stop_command",
    ] {
        assert_eq!(risk_of(name), registry::Risk::Execute, "{name}");
    }
    for name in [
        "list_directory",
        "read_file",
        "search_files",
        "search_content",
        "get_command_output",
        "file_info",
        "get_environment",
    ] {
        assert_eq!(risk_of(name), registry::Risk::Read, "{name}");
    }
    let info = tools.iter().find(|tool| tool.name == "file_info").unwrap();
    assert_eq!(info.supported_modes, modes.as_slice());
    for name in ["execute_powershell", "execute_cmd"] {
        let tool = tools.iter().find(|tool| tool.name == name).unwrap();
        assert_eq!(tool.supported_modes, ["full_access"], "{name}");
    }
}

#[test]
fn v2_requires_current_revision_and_v1_stays_compatible() {
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let read = || call(&s, "read_file", json!({"path":"note.txt"}));
    assert_eq!(run(&s, read(), |_| false).unwrap(), "hello");
    let legacy: Call = serde_json::from_value(json!({
        "name": "read_file",
        "arguments": {"path": "note.txt"},
        "mode": "auto_review",
        "workspace": s.roots[0].clone()
    }))
    .unwrap();
    assert_eq!(run(&s, legacy, |_| false).unwrap(), "hello");

    let mut missing = read();
    missing.tool_call_id = Some("call_1".into());
    let error = run(&s, missing, |_| false).unwrap_err();
    assert!(error.contains("revision"), "{error}");

    let mut stale = v2(read());
    stale.revision = Some("999".into());
    let error = run(&s, stale, |_| false).unwrap_err();
    assert!(error.contains("版本"), "{error}");

    let mut stale_manifest = read();
    stale_manifest.manifest_digest = Some("sha256:test".into());
    stale_manifest.revision = Some("999".into());
    assert!(run(&s, stale_manifest, |_| false).is_err());

    assert_eq!(run(&s, v2(read()), |_| false).unwrap(), "hello");
}

#[test]
fn declared_risk_cannot_lower_registered_risk() {
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    let write = || {
        let mut c = call(
            &s,
            "write_file",
            json!({"path":"hello.txt","content":"data"}),
        );
        c.risk = Some("read".into());
        c
    };
    assert!(run(&s, write(), |_| false).is_err());
    assert!(!dir.path().join("hello.txt").exists());
    assert!(run(&s, write(), |_| true).unwrap_err().contains("声明风险"));
    assert!(!dir.path().join("hello.txt").exists());
    let mut authorized = write();
    authorized.risk = Some("write".into());
    run(&s, v2(authorized), |_| true).unwrap();
    assert!(dir.path().join("hello.txt").exists());

    let mut command = call(&s, "execute_command", json!({"command":"pwd; ls"}));
    command.risk = Some("read".into());
    assert!(run(&s, command, |_| false).is_err());
    let mut command = call(&s, "execute_command", json!({"command":"pwd"}));
    command.risk = Some("read".into());
    assert!(run(&s, command, |_| true).unwrap_err().contains("声明风险"));
    let mut start = v2(call(&s, "execute_command", json!({"command":"pwd"})));
    start.risk = Some("execute".into());
    let job = run(&s, start, |_| true).unwrap();
    // v2 自动审批下原生层不再弹确认框：声明风险不足仍拒绝，风险一致则直接执行。
    let mut lowered_stop = v2(call(
        &s,
        "stop_command",
        json!({"command_id":job["command_id"]}),
    ));
    lowered_stop.risk = Some("read".into());
    assert!(run(&s, lowered_stop, |_| false)
        .unwrap_err()
        .contains("声明风险"));
    let mut stop = v2(call(
        &s,
        "stop_command",
        json!({"command_id":job["command_id"]}),
    ));
    stop.risk = Some("execute".into());
    assert!(run(&s, stop, |_| false).is_ok());
    assert_eq!(job["exit_code"], 0);

    let mut invalid = call(&s, "read_file", json!({"path":"hello.txt"}));
    invalid.risk = Some("admin".into());
    let error = run(&s, invalid, |_| false).unwrap_err();
    assert!(error.contains("未知风险"), "{error}");
}

#[test]
fn file_info_reports_metadata_and_supports_all_modes() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = scope(dir.path());
    fs::write(dir.path().join("note.txt"), "abc").unwrap();
    fs::create_dir(dir.path().join("sub")).unwrap();
    let data = run(
        &s,
        call(&s, "file_info", json!({"path":"note.txt"})),
        |_| false,
    )
    .unwrap();
    let expected = dir.path().join("note.txt").canonicalize().unwrap();
    let normalized = expected
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_owned();
    assert_eq!(data["path"].as_str().unwrap(), normalized);
    assert_eq!(data["directory"], false);
    assert_eq!(data["bytes"], 3);
    let modified = fs::metadata(&expected)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert_eq!(data["modified"].as_u64().unwrap(), modified);

    let dir_info = run(&s, call(&s, "file_info", json!({"path":"sub"})), |_| false).unwrap();
    assert_eq!(dir_info["directory"], true);

    for mode in ["write_approval", "auto_review"] {
        let mut c = call(&s, "file_info", json!({"path":"note.txt"}));
        c.mode = mode.into();
        run(&s, c, |_| false).unwrap();
    }
    s.full_access = true;
    let mut full = call(&s, "file_info", json!({"path":"note.txt"}));
    full.mode = "full_access".into();
    run(&s, full, |_| false).unwrap();

    fs::write(dir.path().join(".env"), "secret").unwrap();
    assert!(run(&s, call(&s, "file_info", json!({"path":".env"})), |_| false).is_err());
    assert!(run(
        &s,
        v2(call(&s, "file_info", json!({"path":"note.txt"}))),
        |_| false
    )
    .is_ok());
}

#[test]
fn full_access_allows_empty_roots_and_resolves_paths() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("note.txt"), "hello full").unwrap();
    fs::write(outside.path().join("outside.txt"), "outside").unwrap();
    let home = home_of(dir.path());
    let s = Settings {
        roots: Vec::new(),
        tools: all_tools(),
        full_access: true,
    };
    let read = |path: String| {
        run_with(
            &s,
            full_call(&home, "read_file", json!({"path": path})),
            AccessMode::FullAccess,
            || Ok(home.clone()),
            |_| false,
        )
    };
    // 相对路径按原生解析的默认工作目录解析
    assert_eq!(read("note.txt".into()).unwrap(), "hello full");
    // 绝对路径无需允许目录授权
    let absolute = normalize(&outside.path().join("outside.txt").canonicalize().unwrap());
    assert_eq!(read(absolute).unwrap(), "outside");
    // 不存在的文件返回错误，不猜测其它位置
    assert!(read("missing.txt".into()).is_err());
    let missing = normalize(&outside.path().join("missing.txt"));
    assert!(read(missing).is_err());
}

#[test]
fn default_workspace_resolution_reports_specific_errors() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        resolve_home(dir.path(), None).unwrap(),
        normalize(&dir.path().canonicalize().unwrap())
    );

    let missing = dir.path().join("missing-home");
    let error = resolve_home(&missing, None).unwrap_err();
    assert!(error.contains("不存在"), "{error}");

    let unc = Path::new(r"\\server\share");
    let error = resolve_home(unc, None).unwrap_err();
    assert!(error.contains("网络") || error.contains("UNC"), "{error}");

    let install = dir.path().join("install");
    fs::create_dir(&install).unwrap();
    let error = resolve_home(&install, Some(&install)).unwrap_err();
    assert!(error.contains("安装目录"), "{error}");

    let error = resolve_home(Path::new(""), None).unwrap_err();
    assert!(error.contains("为空"), "{error}");

    #[cfg(windows)]
    {
        let error = resolve_home(Path::new(r"C:\"), None).unwrap_err();
        assert!(error.contains("根目录"), "{error}");
    }
}

#[test]
fn full_access_default_workspace_failure_is_not_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let s = Settings {
        roots: vec![home.clone()],
        tools: all_tools(),
        full_access: true,
    };
    let error = run_with(
        &s,
        full_call(&home, "read_file", json!({"path":"note.txt"})),
        AccessMode::FullAccess,
        || Err("主目录不可用".to_owned()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("主目录不可用"), "{error}");
}

#[test]
fn forged_mode_is_rejected_against_active_mode() {
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let auto = call(&s, "read_file", json!({"path":"note.txt"}));
    let error = run_with(
        &s,
        auto,
        AccessMode::WriteApproval,
        || Ok(s.roots[0].clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("活动模式"), "{error}");

    // 生产入口读取进程内活动模式，新进程默认写入审批。
    assert_eq!(current_mode().unwrap(), AccessMode::WriteApproval);
    let error = super::run(
        &s,
        call(&s, "read_file", json!({"path":"note.txt"})),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("活动模式"), "{error}");

    let mut reverse = call(&s, "read_file", json!({"path":"note.txt"}));
    reverse.mode = "write_approval".into();
    let error = run_with(
        &s,
        reverse,
        AccessMode::FullAccess,
        || Ok(s.roots[0].clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("活动模式"), "{error}");
    assert!(AccessMode::parse("unknown").is_err());
}

#[test]
fn forged_workspace_is_rejected() {
    let home_dir = tempfile::tempdir().unwrap();
    let other_dir = tempfile::tempdir().unwrap();
    let home = home_of(home_dir.path());
    let other = home_of(other_dir.path());
    let s = Settings {
        roots: vec![home.clone(), other.clone()],
        tools: all_tools(),
        full_access: true,
    };
    // 即使在允许目录内，也不能冒充原生解析的完全访问默认目录。
    let error = run_with(
        &s,
        full_call(&other, "list_directory", json!({"path":"."})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("不一致"), "{error}");

    // 空字符串不能当作通配符。
    let error = run_with(
        &s,
        full_call("", "list_directory", json!({"path":"."})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("工作目录"), "{error}");

    let bogus = normalize(&home_dir.path().join("not-there"));
    let error = run_with(
        &s,
        full_call(&bogus, "list_directory", json!({"path":"."})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(
        error.contains("不可用") || error.contains("不一致"),
        "{error}"
    );
}

#[test]
fn revoked_or_exited_full_access_fails_without_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    fs::write(dir.path().join("note.txt"), "secret").unwrap();
    let mut s = Settings {
        roots: vec![home.clone()],
        tools: all_tools(),
        full_access: true,
    };
    // 完全访问下写操作仍需原生确认。
    let write_new = full_call(&home, "write_file", json!({"path":"new.txt","content":"x"}));
    let error = run_with(
        &s,
        write_new,
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| false,
    )
    .unwrap_err();
    assert!(error.contains("拒绝"), "{error}");
    assert!(!dir.path().join("new.txt").exists());
    let write_new = full_call(&home, "write_file", json!({"path":"new.txt","content":"x"}));
    run_with(
        &s,
        write_new,
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap();
    assert!(dir.path().join("new.txt").exists());

    // 退出完全访问后，旧的高权限调用直接失败，不降级到受限模式。
    let error = run_with(
        &s,
        full_call(&home, "read_file", json!({"path":"note.txt"})),
        AccessMode::WriteApproval,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("活动模式"), "{error}");
    let error = run_with(
        &s,
        full_call(
            &home,
            "write_file",
            json!({"path":"blocked.txt","content":"x"}),
        ),
        AccessMode::WriteApproval,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("活动模式"), "{error}");
    assert!(!dir.path().join("blocked.txt").exists());

    // 撤销本机许可后，即使活动模式残留完全访问也拒绝。
    s.full_access = false;
    let error = run_with(
        &s,
        full_call(&home, "read_file", json!({"path":"note.txt"})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| true,
    )
    .unwrap_err();
    assert!(error.contains("许可"), "{error}");
    assert!(validate_mode_switch(AccessMode::FullAccess, false).is_err());
    assert!(validate_mode_switch(AccessMode::FullAccess, true).is_ok());
    assert!(validate_mode_switch(AccessMode::WriteApproval, false).is_ok());
}

#[test]
fn full_access_requires_tool_enabled_and_supported() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let mut s = Settings {
        roots: Vec::new(),
        tools: Vec::new(),
        full_access: true,
    };
    let error = run_with(
        &s,
        full_call(&home, "read_file", json!({"path":"note.txt"})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| false,
    )
    .unwrap_err();
    assert!(error.contains("未授权"), "{error}");
    s.tools = all_tools();
    s.tools.retain(|name| name != "read_file");
    let error = run_with(
        &s,
        full_call(&home, "read_file", json!({"path":"note.txt"})),
        AccessMode::FullAccess,
        || Ok(home.clone()),
        |_| false,
    )
    .unwrap_err();
    assert!(error.contains("未授权"), "{error}");
}

#[test]
fn restricted_mode_still_requires_roots() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    let s = Settings {
        roots: Vec::new(),
        tools: all_tools(),
        full_access: true,
    };
    let mut c = full_call(&home, "list_directory", json!({"path":"."}));
    c.mode = "auto_review".into();
    let error = run_with(&s, c, AccessMode::AutoReview, || Ok(home.clone()), |_| true).unwrap_err();
    assert!(error.contains("未授权"), "{error}");
}

#[test]
fn access_state_serializes_contract_fields() {
    let state = AccessState {
        active_mode: AccessMode::WriteApproval,
        full_access: false,
        default_workspace: String::new(),
        default_workspace_error: "解析失败".into(),
    };
    let value = serde_json::to_value(&state).unwrap();
    assert_eq!(
        value,
        json!({
            "active_mode": "write_approval",
            "full_access": false,
            "default_workspace": "",
            "default_workspace_error": "解析失败"
        })
    );
    for (mode, text) in [
        (AccessMode::WriteApproval, "write_approval"),
        (AccessMode::AutoReview, "auto_review"),
        (AccessMode::FullAccess, "full_access"),
    ] {
        let p = AccessMode::parse(text).unwrap();
        assert_eq!(p, mode);
        assert_eq!(serde_json::to_value(p).unwrap(), text);
        assert_eq!(p.as_str(), text);
    }
}

thread_local! {
    static CONFIRM_CALLS: Cell<usize> = Cell::new(0);
}
fn counting_confirm(_: &str) -> bool {
    CONFIRM_CALLS.with(|calls| calls.set(calls.get() + 1));
    true
}
fn denying_confirm(_: &str) -> bool {
    CONFIRM_CALLS.with(|calls| calls.set(calls.get() + 1));
    false
}
fn confirm_calls() -> usize {
    CONFIRM_CALLS.with(|calls| calls.get())
}
fn reset_confirm_calls() {
    CONFIRM_CALLS.with(|calls| calls.set(0));
}

fn risk_name(risk: registry::Risk) -> &'static str {
    match risk {
        registry::Risk::Read => "read",
        registry::Risk::Write => "write",
        registry::Risk::Execute => "execute",
    }
}

/// v2 调用：补齐注册表版本、工具调用标识、清单摘要与风险声明。
fn v2_call(mut call: Call) -> Call {
    let tool = registry::find(&call.name).expect("测试调用需使用已注册工具");
    call.revision = Some(tool.revision.to_owned());
    let id = unique_call_id();
    call.tool_call_id = Some(id.clone());
    call.event_id = Some(id);
    call.manifest_digest = Some("sha256:test".into());
    call.risk = Some(risk_name(tool.risk).to_owned());
    call
}

fn run_in(
    s: &Settings,
    active: AccessMode,
    home: &str,
    call: Call,
    confirm: fn(&str) -> bool,
) -> Result<Value> {
    let log = tempfile::tempdir().map_err(err)?;
    mutations::with_operation_log(log.path(), || {
        run_with(s, call, active, || Ok(home.to_owned()), confirm)
    })
}

fn licensed_settings(home: &str) -> Settings {
    Settings {
        roots: vec![home.to_owned()],
        tools: all_tools(),
        full_access: true,
    }
}

/// 构造指定模式的 v2 调用；完全访问使用原生解析的默认工作目录。
fn mode_call(s: &Settings, home: &str, mode: &str, name: &str, arguments: Value) -> Call {
    let mut c = if mode == "full_access" {
        full_call(home, name, arguments)
    } else {
        call(s, name, arguments)
    };
    c.mode = mode.into();
    v2_call(c)
}

#[test]
fn legacy_authorization_field_is_ignored() {
    // 旧事件可能仍带 authorization；原生层不再解析该字段，不得因此拒绝调用或改变行为。
    let dir = tempfile::tempdir().unwrap();
    let s = scope(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let legacy: Call = serde_json::from_value(json!({
        "name": "read_file",
        "arguments": {"path": "note.txt"},
        "mode": "auto_review",
        "workspace": s.roots[0].clone(),
        "authorization": {"action": "auto", "source": "mode_preauthorized", "policy_version": 2}
    }))
    .unwrap();
    assert_eq!(run(&s, legacy, |_| false).unwrap(), "hello");
}

#[test]
fn v2_native_confirmation_follows_active_mode() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let s = licensed_settings(&home);

    // 写入审批：只读直接执行，写入与命令仍由原生确认把关。
    reset_confirm_calls();
    let read = mode_call(
        &s,
        &home,
        "write_approval",
        "read_file",
        json!({"path": "note.txt"}),
    );
    assert_eq!(
        run_in(&s, AccessMode::WriteApproval, &home, read, counting_confirm).unwrap(),
        "hello"
    );
    assert_eq!(confirm_calls(), 0);

    for (name, args) in [
        ("write_file", json!({"path": "wa.txt", "content": "x"})),
        ("execute_command", json!({"command": "pwd"})),
    ] {
        reset_confirm_calls();
        let c = mode_call(&s, &home, "write_approval", name, args);
        let error = run_in(&s, AccessMode::WriteApproval, &home, c, denying_confirm).unwrap_err();
        assert!(error.contains("拒绝"), "{name}: {error}");
        assert_eq!(confirm_calls(), 1, "{name}");
    }
    assert!(!dir.path().join("wa.txt").exists());

    reset_confirm_calls();
    let approved = mode_call(
        &s,
        &home,
        "write_approval",
        "write_file",
        json!({"path": "wa.txt", "content": "approved"}),
    );
    run_in(
        &s,
        AccessMode::WriteApproval,
        &home,
        approved,
        counting_confirm,
    )
    .unwrap();
    assert_eq!(confirm_calls(), 1);
    assert!(dir.path().join("wa.txt").exists());

    // 自动审批与完全访问：写入与命令不再弹原生确认框，审批由桌面端与 DM 判定。
    for (mode, active) in [
        ("auto_review", AccessMode::AutoReview),
        ("full_access", AccessMode::FullAccess),
    ] {
        reset_confirm_calls();
        let file = format!("{mode}.txt");
        let write = mode_call(
            &s,
            &home,
            mode,
            "write_file",
            json!({"path": file, "content": "auto"}),
        );
        run_in(&s, active, &home, write, denying_confirm).unwrap();
        let command = mode_call(&s, &home, mode, "execute_command", json!({"command": "pwd"}));
        run_in(&s, active, &home, command, denying_confirm).unwrap();
        assert_eq!(confirm_calls(), 0, "{mode}");
        assert!(dir.path().join(&file).exists(), "{mode}");
    }
}

#[test]
fn v1_calls_keep_native_confirmation_in_every_mode() {
    let dir = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    let s = licensed_settings(&home);

    for (mode, active) in [
        ("write_approval", AccessMode::WriteApproval),
        ("auto_review", AccessMode::AutoReview),
        ("full_access", AccessMode::FullAccess),
    ] {
        let path = format!("v1-{mode}.txt");
        let build = |content: &str| {
            let mut c = if mode == "full_access" {
                full_call(
                    &home,
                    "write_file",
                    json!({"path": path.clone(), "content": content}),
                )
            } else {
                call(
                    &s,
                    "write_file",
                    json!({"path": path.clone(), "content": content}),
                )
            };
            c.mode = mode.into();
            c
        };

        // v1 调用没有 v2 标识：任何模式下写入都保留原生确认。
        reset_confirm_calls();
        let error = run_in(&s, active, &home, build("denied"), denying_confirm).unwrap_err();
        assert!(error.contains("拒绝"), "{mode}: {error}");
        assert_eq!(confirm_calls(), 1, "{mode}");
        assert!(!dir.path().join(&path).exists(), "{mode}");

        reset_confirm_calls();
        run_in(&s, active, &home, build("allowed"), counting_confirm).unwrap();
        assert_eq!(confirm_calls(), 1, "{mode}");
        assert!(dir.path().join(&path).exists(), "{mode}");
    }
}

#[test]
fn auto_modes_reject_sensitive_paths_without_confirm() {
    let dir = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
    fs::write(dir.path().join("desktop-tools.json"), "{}").unwrap();
    fs::write(outside.path().join("outside.txt"), "outside").unwrap();
    let s = licensed_settings(&home);
    let auto_modes = [
        ("auto_review", AccessMode::AutoReview),
        ("full_access", AccessMode::FullAccess),
    ];

    // v2 自动审批与完全访问：敏感路径与本机配置直接拒绝，不弹确认框。
    for (mode, active) in auto_modes {
        for path in [".env", "desktop-tools.json"] {
            reset_confirm_calls();
            let c = mode_call(&s, &home, mode, "read_file", json!({"path": path}));
            let error = run_in(&s, active, &home, c, counting_confirm).unwrap_err();
            assert!(error.contains("敏感"), "{mode}/{path}: {error}");
            assert_eq!(confirm_calls(), 0, "{mode}/{path}");
        }

        // 写入敏感路径同样拒绝，文件保持不变。
        reset_confirm_calls();
        let c = mode_call(
            &s,
            &home,
            mode,
            "write_file",
            json!({"path": ".env", "content": "overwrite"}),
        );
        assert!(
            run_in(&s, active, &home, c, counting_confirm).is_err(),
            "{mode}"
        );
        assert_eq!(confirm_calls(), 0, "{mode}");
        assert_eq!(
            fs::read_to_string(dir.path().join(".env")).unwrap(),
            "SECRET=1"
        );
    }

    // v1 自动审批同样拒绝敏感路径，不弹确认框。
    reset_confirm_calls();
    let mut legacy = call(&s, "read_file", json!({"path": ".env"}));
    legacy.mode = "auto_review".into();
    let error = run_in(&s, AccessMode::AutoReview, &home, legacy, counting_confirm).unwrap_err();
    assert!(error.contains("敏感"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 敏感路径在任何模式下都直接拒绝，不再弹原生确认框（§10.2）。
    for (mode, active) in [
        ("write_approval", AccessMode::WriteApproval),
        ("full_access", AccessMode::FullAccess),
    ] {
        reset_confirm_calls();
        let mut legacy = if mode == "full_access" {
            full_call(&home, "read_file", json!({"path": ".env"}))
        } else {
            call(&s, "read_file", json!({"path": ".env"}))
        };
        legacy.mode = mode.into();
        let error = run_in(&s, active, &home, legacy, denying_confirm).unwrap_err();
        assert!(error.contains("敏感"), "{mode}: {error}");
        assert_eq!(confirm_calls(), 0, "{mode}");
    }

    // 越界路径与 UNC 在自动路径下直接拒绝，不弹确认框。
    for bad in [
        "../outside.txt",
        r"\\server\share\secret.txt",
        "//server/share/secret.txt",
    ] {
        reset_confirm_calls();
        let c = mode_call(&s, &home, "auto_review", "read_file", json!({"path": bad}));
        assert!(
            run_in(&s, AccessMode::AutoReview, &home, c, counting_confirm).is_err(),
            "{bad}"
        );
        assert_eq!(confirm_calls(), 0, "{bad}");
    }

    // 受限模式自动路径不允许绝对路径越界。
    reset_confirm_calls();
    let absolute = normalize(&outside.path().join("outside.txt").canonicalize().unwrap());
    let c = mode_call(
        &s,
        &home,
        "auto_review",
        "read_file",
        json!({"path": absolute}),
    );
    assert!(run_in(&s, AccessMode::AutoReview, &home, c, counting_confirm).is_err());
    assert_eq!(confirm_calls(), 0);

    // 链接与重解析点在自动路径下直接拒绝，不弹确认框。
    #[cfg(windows)]
    {
        let link_path = dir.path().join("link.txt");
        let target = dir.path().join("note.txt");
        if std::os::windows::fs::symlink_file(&target, &link_path).is_ok() {
            reset_confirm_calls();
            let c = mode_call(
                &s,
                &home,
                "auto_review",
                "read_file",
                json!({"path": "link.txt"}),
            );
            let error =
                run_in(&s, AccessMode::AutoReview, &home, c, counting_confirm).unwrap_err();
            assert!(
                error.contains("链接") || error.contains("重解析"),
                "{error}"
            );
            assert_eq!(confirm_calls(), 0);
        }
    }
}

#[test]
fn v2_guards_stay_enforced_without_native_confirm() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let home = home_of(dir.path());
    let other_home = home_of(other.path());
    fs::write(dir.path().join("note.txt"), "hello").unwrap();
    let s = licensed_settings(&home);

    // 未知工具直接拒绝。
    reset_confirm_calls();
    let mut unknown = full_call(&home, "not_a_tool", json!({}));
    unknown.revision = Some("1".into());
    unknown.tool_call_id = Some("call_1".into());
    unknown.manifest_digest = Some("sha256:test".into());
    unknown.risk = Some("read".into());
    assert!(run_in(&s, AccessMode::FullAccess, &home, unknown, counting_confirm).is_err());
    assert_eq!(confirm_calls(), 0);

    // revision 不匹配直接拒绝。
    reset_confirm_calls();
    let mut stale = mode_call(
        &s,
        &home,
        "full_access",
        "read_file",
        json!({"path": "note.txt"}),
    );
    stale.revision = Some("999".into());
    let error = run_in(&s, AccessMode::FullAccess, &home, stale, counting_confirm).unwrap_err();
    assert!(error.contains("版本"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 声明风险低于注册风险直接拒绝。
    reset_confirm_calls();
    let mut lowered = mode_call(
        &s,
        &home,
        "full_access",
        "write_file",
        json!({"path": "lowered.txt", "content": "x"}),
    );
    lowered.risk = Some("read".into());
    let error = run_in(&s, AccessMode::FullAccess, &home, lowered, counting_confirm).unwrap_err();
    assert!(error.contains("声明风险"), "{error}");
    assert_eq!(confirm_calls(), 0);
    assert!(!dir.path().join("lowered.txt").exists());

    // 空工作目录直接拒绝。
    reset_confirm_calls();
    let mut empty = mode_call(
        &s,
        &home,
        "full_access",
        "list_directory",
        json!({"path": "."}),
    );
    empty.workspace = String::new();
    let error = run_in(&s, AccessMode::FullAccess, &home, empty, counting_confirm).unwrap_err();
    assert!(error.contains("工作目录"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 完全访问工作区与原生解析不一致直接拒绝。
    reset_confirm_calls();
    let mut forged = mode_call(
        &s,
        &home,
        "full_access",
        "list_directory",
        json!({"path": "."}),
    );
    forged.workspace = other_home.clone();
    let error = run_in(&s, AccessMode::FullAccess, &home, forged, counting_confirm).unwrap_err();
    assert!(error.contains("不一致"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 工具未启用直接拒绝。
    reset_confirm_calls();
    let mut disabled = licensed_settings(&home);
    disabled.tools.clear();
    let c = mode_call(
        &disabled,
        &home,
        "full_access",
        "read_file",
        json!({"path": "note.txt"}),
    );
    let error = run_in(&disabled, AccessMode::FullAccess, &home, c, counting_confirm).unwrap_err();
    assert!(error.contains("未授权"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 撤销本机许可后即使活动模式仍是完全访问也拒绝。
    reset_confirm_calls();
    let mut revoked = licensed_settings(&home);
    revoked.full_access = false;
    let c = mode_call(
        &revoked,
        &home,
        "full_access",
        "read_file",
        json!({"path": "note.txt"}),
    );
    let error = run_in(&revoked, AccessMode::FullAccess, &home, c, counting_confirm).unwrap_err();
    assert!(error.contains("许可"), "{error}");
    assert_eq!(confirm_calls(), 0);

    // 退出完全访问后旧的高权限调用失败，不降级重跑。
    reset_confirm_calls();
    let c = mode_call(
        &s,
        &home,
        "full_access",
        "write_file",
        json!({"path": "exit.txt", "content": "x"}),
    );
    let error = run_in(&s, AccessMode::WriteApproval, &home, c, counting_confirm).unwrap_err();
    assert!(error.contains("活动模式"), "{error}");
    assert_eq!(confirm_calls(), 0);
    assert!(!dir.path().join("exit.txt").exists());
}
