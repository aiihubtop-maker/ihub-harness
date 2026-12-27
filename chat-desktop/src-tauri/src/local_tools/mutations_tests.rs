use super::mutations::{
    with_create_failpoint, with_delete_verify_hook, with_operation_log, with_recycle_backend,
};
use super::patch::{with_patch_hook, PatchHook};
use super::registry::{Context, PathRule, Risk, Tool};
use super::*;
use std::sync::{LazyLock, Mutex};

fn all_tools() -> Vec<Tool> {
    let mut list = mutations::tools();
    list.extend(patch::tools());
    list
}

fn find_tool<'a>(tools: &'a [Tool], name: &str) -> &'a Tool {
    tools
        .iter()
        .find(|tool| tool.name == name)
        .unwrap_or_else(|| panic!("缺少工具 {name}"))
}

fn make_call(root: &Path, name: &str, args: Value) -> Call {
    // 通过 JSON 构造，兼容 Call 后续新增的可选协议字段。
    serde_json::from_value(json!({
        "name": name,
        "arguments": args,
        "mode": "auto_review",
        "workspace": normalize(&root.canonicalize().unwrap()),
    }))
    .unwrap()
}

fn with_event(mut call: Call, id: &str) -> Call {
    call.event_id = Some(id.to_owned());
    call.tool_call_id = Some(id.to_owned());
    call
}

/// 模拟 run_with：按 PathRule 解析路径，并在 Write 工具上固定写入前内容。
fn run_tool(tool: &Tool, root: &Path, call: &Call, full: bool) -> Result<Value> {
    // 与 run_with 保持一致：工作区根在解析路径前先规范化（Windows 会增加 \\?\ 前缀）。
    let root = root.canonicalize().map_err(err)?;
    let path = match tool.path_rule {
        PathRule::None => None,
        PathRule::Existing => {
            let raw = call.arguments["path"].as_str().ok_or("缺少路径")?;
            Some(resolve(&root, raw, full, false)?)
        }
        PathRule::Create => {
            let raw = call.arguments["path"].as_str().ok_or("缺少路径")?;
            // 既有 resolve 对多级缺失父目录会直接返回 OS 错误；交给工具自身预检
            // 给出“缺少父目录，请调用 create_directory”的明确提示。
            match resolve(&root, raw, full, true) {
                Ok(path) => Some(path),
                Err(_) => None,
            }
        }
    };
    let before = match path.as_deref() {
        Some(p) if tool.risk == Risk::Write && p.try_exists().map_err(err)? => {
            Some(read(p, 65536)?)
        }
        _ => None,
    };
    let ctx = Context {
        root: &root,
        path: path.as_deref(),
        call,
        full,
        before,
    };
    (tool.execute)(&ctx)
}

fn run_named(name: &str, root: &Path, call: &Call, full: bool) -> Result<Value> {
    let tools = all_tools();
    let tool = find_tool(&tools, name);
    run_tool(tool, root, call, full)
}

fn call_tool(name: &str, root: &Path, args: Value, full: bool) -> Result<Value> {
    let call = make_call(root, name, args);
    run_named(name, root, &call, full)
}

fn run_with_before(
    name: &str,
    root: &Path,
    call: &Call,
    full: bool,
    before: Option<String>,
) -> Result<Value> {
    let tools = all_tools();
    let tool = find_tool(&tools, name);
    let root = root.canonicalize().map_err(err)?;
    let raw = call.arguments["path"].as_str().ok_or("缺少路径")?;
    let path = match tool.path_rule {
        PathRule::None => None,
        PathRule::Existing => Some(resolve(&root, raw, full, false)?),
        PathRule::Create => Some(resolve(&root, raw, full, true)?),
    };
    let ctx = Context {
        root: &root,
        path: path.as_deref(),
        call,
        full,
        before,
    };
    (tool.execute)(&ctx)
}

static PATCH_MUTATE: LazyLock<Mutex<Option<(PathBuf, Vec<u8>)>>> =
    LazyLock::new(|| Mutex::new(None));

fn apply_external_mutation() {
    if let Some((path, data)) = PATCH_MUTATE.lock().unwrap().as_ref() {
        fs::write(path, data).unwrap();
    }
}

static DELETE_MUTATE: LazyLock<Mutex<Option<(PathBuf, Vec<u8>)>>> =
    LazyLock::new(|| Mutex::new(None));

fn apply_delete_mutation() {
    if let Some((path, data)) = DELETE_MUTATE.lock().unwrap().as_ref() {
        fs::write(path, data).unwrap();
    }
}

fn mock_recycle_fail(_: &Path) -> Result<()> {
    Err("模拟系统拒绝回收站操作".into())
}

fn mock_recycle_noop(_: &Path) -> Result<()> {
    Ok(())
}

fn mock_recycle_rename(path: &Path) -> Result<()> {
    let parent = path.parent().ok_or("缺少父目录")?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "item".into());
    let recycled = parent.join(format!(".recycled-{name}-{}", uuid::Uuid::new_v4()));
    fs::rename(path, recycled).map_err(err)
}

#[cfg(windows)]
fn make_dir_link(link: &Path, target: &Path) -> bool {
    if std::os::windows::fs::symlink_dir(target, link).is_ok() {
        return true;
    }
    let cmd = PathBuf::from(
        env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()),
    )
    .join("System32\\cmd.exe");
    std::process::Command::new(cmd)
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn make_dir_link(_link: &Path, _target: &Path) -> bool {
    false
}

#[cfg(windows)]
fn remove_dir_link(link: &Path) {
    let _ = fs::remove_dir(link);
}

#[cfg(not(windows))]
fn remove_dir_link(_link: &Path) {}

// ---------------------------------------------------------------------------
// 工具定义、Schema、未知字段与默认值
// ---------------------------------------------------------------------------

#[test]
fn tool_definitions_schema_and_unknown_fields() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a.txt"), "x").unwrap();
    let tools = all_tools();
    let names: Vec<&str> = tools.iter().map(|tool| tool.name).collect();
    assert_eq!(
        names,
        vec![
            "write_file",
            "edit_file",
            "create_directory",
            "move_file",
            "delete_file",
            "apply_patch"
        ]
    );
    let all_modes = ["write_approval", "auto_review", "full_access"];
    for tool in &tools {
        assert_eq!(tool.risk, Risk::Write, "{}", tool.name);
        assert_eq!(tool.execution, "desktop");
        assert_eq!(tool.supported_modes, all_modes.as_slice());
        assert_eq!(tool.parameters["type"], "object");
        assert_eq!(tool.parameters["additionalProperties"], false);
        assert!(!tool.description.contains("\\"));
        assert!(!tool.parameters.to_string().contains("H:\\\\work"));
        let required = tool.parameters["required"].as_array().unwrap();
        assert!(!required.is_empty());
        for key in required {
            let key = key.as_str().unwrap();
            assert!(tool.parameters["properties"].get(key).is_some());
        }
        for (_, prop) in tool.parameters["properties"].as_object().unwrap() {
            if let Some(object) = prop.as_object() {
                if object.get("type").and_then(Value::as_str) == Some("object") {
                    assert_eq!(object.get("additionalProperties"), Some(&json!(false)));
                }
            }
        }
    }
    let revision = |name: &str| find_tool(&tools, name).revision;
    assert_eq!(revision("write_file"), "2");
    assert_eq!(revision("edit_file"), "2");
    for name in [
        "create_directory",
        "move_file",
        "delete_file",
        "apply_patch",
    ] {
        assert_eq!(revision(name), "1");
    }
    assert_eq!(find_tool(&tools, "write_file").path_rule, PathRule::Create);
    assert_eq!(find_tool(&tools, "edit_file").path_rule, PathRule::Existing);
    for name in [
        "create_directory",
        "move_file",
        "delete_file",
        "apply_patch",
    ] {
        assert_eq!(find_tool(&tools, name).path_rule, PathRule::None);
    }
    let write_params = &find_tool(&tools, "write_file").parameters;
    assert_eq!(
        write_params["properties"]["newline"]["enum"],
        json!(["preserve", "lf", "crlf"])
    );
    let edit_params = &find_tool(&tools, "edit_file").parameters;
    assert_eq!(edit_params["properties"]["expected_matches"]["minimum"], 1);
    assert_eq!(edit_params["properties"]["expected_matches"]["default"], 1);

    let cases: Vec<(&str, Value)> = vec![
        (
            "write_file",
            json!({"path":"a.txt","content":"x","bogus":true}),
        ),
        (
            "edit_file",
            json!({"path":"a.txt","old_text":"x","new_text":"y","bogus":1}),
        ),
        ("create_directory", json!({"path":"d","bogus":1})),
        (
            "move_file",
            json!({"source":"a","destination":"b","bogus":1}),
        ),
        ("delete_file", json!({"path":"a","bogus":1})),
        (
            "apply_patch",
            json!({"patch":"--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n","bogus":1}),
        ),
    ];
    for (name, args) in cases {
        let error = call_tool(name, dir.path(), args, false).unwrap_err();
        assert!(error.contains("未知参数"), "{name}: {error}");
    }
    // 非法默认值类型被拒绝。
    assert!(call_tool(
        "write_file",
        dir.path(),
        json!({"path":"a.txt","content":"x","dry_run":"yes"}),
        false
    )
    .unwrap_err()
    .contains("布尔"));
    assert!(call_tool(
        "edit_file",
        dir.path(),
        json!({"path":"a.txt","old_text":"x","new_text":"y","expected_matches":0}),
        false
    )
    .unwrap_err()
    .contains("正整数"));
    assert!(call_tool(
        "write_file",
        dir.path(),
        json!({"path":"a.txt","content":"x","newline":"cr"}),
        false
    )
    .unwrap_err()
    .contains("不支持"));
}

#[test]
fn defaults_work_when_new_parameters_omitted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // write_file 省略新参数：新建默认 LF 无 BOM
    call_tool("write_file", root, json!({"path":"a.txt","content":"a\nb\n"}), false).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"a\nb\n");
    // edit_file 默认要求唯一匹配
    call_tool(
        "edit_file",
        root,
        json!({"path":"a.txt","old_text":"a","new_text":"A"}),
        false,
    )
    .unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"A\nb\n");
    // create_directory 默认 parents=false、exist_ok=true
    let created = call_tool("create_directory", root, json!({"path":"only"}), false).unwrap();
    assert_eq!(created["created"], true);
    let again = call_tool("create_directory", root, json!({"path":"only"}), false).unwrap();
    assert_eq!(again["already_exists"], true);
    assert_eq!(again["created"], false);
    assert!(call_tool(
        "create_directory",
        root,
        json!({"path":"only","exist_ok":false}),
        false
    )
    .unwrap_err()
    .contains("存在"));
    assert!(call_tool("create_directory", root, json!({"path":"a/b"}), false)
        .unwrap_err()
        .contains("父目录"));
    // move_file 默认禁止覆盖
    fs::write(root.join("m1.txt"), "one").unwrap();
    fs::write(root.join("m2.txt"), "two").unwrap();
    assert!(call_tool(
        "move_file",
        root,
        json!({"source":"m1.txt","destination":"m2.txt"}),
        false
    )
    .unwrap_err()
    .contains("已存在"));
    assert_eq!(fs::read_to_string(root.join("m1.txt")).unwrap(), "one");
    assert_eq!(fs::read_to_string(root.join("m2.txt")).unwrap(), "two");
    // apply_patch base_dir 默认工作目录
    call_tool("write_file", root, json!({"path":"p.txt","content":"old\n"}), false).unwrap();
    let patch = "--- a/p.txt\n+++ b/p.txt\n@@ -1 +1 @@\n-old\n+new\n";
    call_tool("apply_patch", root, json!({"patch": patch}), false).unwrap();
    assert_eq!(fs::read_to_string(root.join("p.txt")).unwrap(), "new\n");
}

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

#[test]
fn write_file_preview_preserves_bom_crlf_and_new_file_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let original = [b"\xEF\xBB\xBF".as_slice(), b"a\r\nb\r\nc\r\n"].concat();
    fs::write(root.join("note.txt"), &original).unwrap();
    let preview = call_tool(
        "write_file",
        root,
        json!({"path":"note.txt","content":"a\nB\nc\n","dry_run":true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["applied"], false);
    assert_eq!(preview["created"], false);
    assert_eq!(preview["added_lines"], 1);
    assert_eq!(preview["removed_lines"], 1);
    assert_eq!(preview["diff_truncated"], false);
    let diff = preview["diff"].as_str().unwrap();
    assert!(diff.contains("-b"), "{diff}");
    assert!(diff.contains("+B"), "{diff}");
    assert!(preview["previous_version"].is_string());
    assert!(preview["version"].is_string());
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), original);

    let applied = call_tool(
        "write_file",
        root,
        json!({"path":"note.txt","content":"a\nB\nc\n"}),
        false,
    )
    .unwrap();
    assert_eq!(applied["applied"], true);
    assert_eq!(applied["version"], preview["version"]);
    assert_eq!(applied["changed_bytes"], 0);
    let expected = [b"\xEF\xBB\xBF".as_slice(), b"a\r\nB\r\nc\r\n"].concat();
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), expected);

    // 新文件 dry_run 不落盘，默认 UTF-8 无 BOM、LF
    let new_preview = call_tool(
        "write_file",
        root,
        json!({"path":"fresh.txt","content":"x\ny\n","dry_run":true}),
        false,
    )
    .unwrap();
    assert_eq!(new_preview["created"], true);
    assert!(!root.join("fresh.txt").exists());
    let created = call_tool(
        "write_file",
        root,
        json!({"path":"fresh.txt","content":"x\ny\n"}),
        false,
    )
    .unwrap();
    assert_eq!(created["created"], true);
    assert_eq!(fs::read(root.join("fresh.txt")).unwrap(), b"x\ny\n");
    // 显式 crlf
    call_tool(
        "write_file",
        root,
        json!({"path":"win.txt","content":"x\ny\n","newline":"crlf"}),
        false,
    )
    .unwrap();
    assert_eq!(fs::read(root.join("win.txt")).unwrap(), b"x\r\ny\r\n");
}

#[test]
fn write_file_guards_versions_create_only_and_limits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("exists.txt"), "base\n").unwrap();
    let error = call_tool(
        "write_file",
        root,
        json!({"path":"exists.txt","content":"new\n","create_only":true}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("create_only"), "{error}");
    assert_eq!(fs::read_to_string(root.join("exists.txt")).unwrap(), "base\n");
    call_tool(
        "write_file",
        root,
        json!({"path":"created.txt","content":"new\n","create_only":true}),
        false,
    )
    .unwrap();
    assert!(root.join("created.txt").exists());
    let error = call_tool(
        "write_file",
        root,
        json!({"path":"missing/sub/x.txt","content":"x"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("create_directory"), "{error}");
    assert!(call_tool(
        "write_file",
        root,
        json!({"path":"exists.txt","content":"v","expected_version":"v1:0:deadbeef"}),
        false
    )
    .unwrap_err()
    .contains("版本"));
    let version = call_tool(
        "write_file",
        root,
        json!({"path":"exists.txt","content":"next\n","dry_run":true}),
        false,
    )
    .unwrap();
    assert!(version["previous_version"].is_string());
    call_tool(
        "write_file",
        root,
        json!({
            "path":"exists.txt",
            "content":"next\n",
            "expected_version": version["previous_version"]
        }),
        false,
    )
    .unwrap();
    assert_eq!(fs::read_to_string(root.join("exists.txt")).unwrap(), "next\n");
    // 敏感路径
    assert!(call_tool(
        "write_file",
        root,
        json!({"path":".env","content":"x"}),
        false
    )
    .unwrap_err()
    .contains("敏感"));
    // 事件体积超限（JSON 转义后超过 65,536）
    let huge_json = "\"".repeat(40_000);
    let error = call_tool(
        "write_file",
        root,
        json!({"path":"big-json.txt","content": huge_json}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("事件体积") || error.contains("上限"), "{error}");
    // 单文件最终超过 64 KiB（多字节 + 换行转换会扩大；这里直接验证事件/最终上限拒绝）
    let too_big = "a".repeat(66_000);
    let error = call_tool(
        "write_file",
        root,
        json!({"path":"big.txt","content": too_big}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("事件体积") || error.contains("65536"), "{error}");
    assert!(!root.join("big.txt").exists());
}

#[test]
fn write_file_approval_window_external_change_and_replay() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let log_dir = tempfile::tempdir().unwrap();
    fs::write(root.join("note.txt"), "old\n").unwrap();
    let call = make_call(root, "write_file", json!({"path":"note.txt","content":"new\n"}));
    fs::write(root.join("note.txt"), "external\n").unwrap();
    let error = run_with_before("write_file", root, &call, false, Some("old\n".into())).unwrap_err();
    assert!(error.contains("外部修改") || error.contains("审批期间"), "{error}");
    assert_eq!(
        fs::read_to_string(root.join("note.txt")).unwrap(),
        "external\n"
    );
    // 同一 operation_id 已完成时返回原回执，不重复产生副作用
    with_operation_log(log_dir.path(), || {
        fs::write(root.join("idem.txt"), "before\n").unwrap();
        let call = with_event(
            make_call(root, "write_file", json!({"path":"idem.txt","content":"first\n"})),
            "op-write-1",
        );
        let first = run_named("write_file", root, &call, false).unwrap();
        assert_eq!(fs::read_to_string(root.join("idem.txt")).unwrap(), "first\n");
        fs::write(root.join("idem.txt"), "external-after\n").unwrap();
        let replay = run_named("write_file", root, &call, false).unwrap();
        assert_eq!(first, replay);
        assert_eq!(
            fs::read_to_string(root.join("idem.txt")).unwrap(),
            "external-after\n"
        );
        let different = with_event(
            make_call(root, "write_file", json!({"path":"idem.txt","content":"other\n"})),
            "op-write-1",
        );
        let error = run_named("write_file", root, &different, false).unwrap_err();
        assert!(error.contains("不同") || error.contains("操作标识"), "{error}");
    });
}

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

#[test]
fn edit_file_match_counts_bom_crlf_and_preview() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let original = [b"\xEF\xBB\xBF".as_slice(), b"one\r\ntwo\r\ntwo\r\n"].concat();
    fs::write(root.join("note.txt"), &original).unwrap();
    let error = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"two","new_text":"three"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("唯一") && error.contains("2"), "{error}");
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), original);
    let error = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"zzz","new_text":"x"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("0"), "{error}");
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), original);
    let error = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"two","new_text":"three","expected_matches":3}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("3") && error.contains("2"), "{error}");
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), original);
    // 禁止模糊匹配
    let error = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"one  two","new_text":"x"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("0"), "{error}");
    let preview = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"two","new_text":"three","expected_matches":2,"dry_run":true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["applied"], false);
    assert_eq!(preview["replacements"], 2);
    assert!(preview["version"].is_string());
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), original);
    let applied = call_tool(
        "edit_file",
        root,
        json!({"path":"note.txt","old_text":"two","new_text":"three","expected_matches":2}),
        false,
    )
    .unwrap();
    assert_eq!(applied["replacements"], 2);
    assert_eq!(applied["version"], preview["version"]);
    let expected = [b"\xEF\xBB\xBF".as_slice(), b"one\r\nthree\r\nthree\r\n"].concat();
    assert_eq!(fs::read(root.join("note.txt")).unwrap(), expected);
    // 空 new_text 仅删除匹配文本，不删除文件
    fs::write(root.join("del.txt"), "abcXYZdef").unwrap();
    call_tool(
        "edit_file",
        root,
        json!({"path":"del.txt","old_text":"XYZ","new_text":""}),
        false,
    )
    .unwrap();
    assert_eq!(fs::read(root.join("del.txt")).unwrap(), b"abcdef");
    // 单匹配预览与版本
    fs::write(root.join("one.txt"), "hello").unwrap();
    let p = call_tool(
        "edit_file",
        root,
        json!({"path":"one.txt","old_text":"hello","new_text":"bye","dry_run":true}),
        false,
    )
    .unwrap();
    let a = call_tool(
        "edit_file",
        root,
        json!({"path":"one.txt","old_text":"hello","new_text":"bye"}),
        false,
    )
    .unwrap();
    assert_eq!(p["version"], a["version"]);
    assert_eq!(a["changed_bytes"], -2);
    assert_eq!(fs::read_to_string(root.join("one.txt")).unwrap(), "bye");
}

#[test]
fn edit_file_versions_approval_window_and_limits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("a.txt"), "hello world").unwrap();
    let preview = call_tool(
        "edit_file",
        root,
        json!({"path":"a.txt","old_text":"hello","new_text":"hi","dry_run":true}),
        false,
    )
    .unwrap();
    assert!(call_tool(
        "edit_file",
        root,
        json!({"path":"a.txt","old_text":"hello","new_text":"hi","expected_version":"v1:0:bad"}),
        false
    )
    .unwrap_err()
    .contains("版本"));
    call_tool(
        "edit_file",
        root,
        json!({
            "path":"a.txt",
            "old_text":"hello",
            "new_text":"hi",
            "expected_version": preview["previous_version"]
        }),
        false,
    )
    .unwrap();
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "hi world");
    // 审批期间外部修改，即使省略 expected_version 也拒绝覆盖
    fs::write(root.join("b.txt"), "original").unwrap();
    let call = make_call(root, "edit_file", json!({"path":"b.txt","old_text":"original","new_text":"edited"}));
    fs::write(root.join("b.txt"), "external change").unwrap();
    let error = run_with_before("edit_file", root, &call, false, Some("original".into())).unwrap_err();
    assert!(error.contains("外部修改") || error.contains("审批期间"), "{error}");
    assert_eq!(
        fs::read_to_string(root.join("b.txt")).unwrap(),
        "external change"
    );
    // 超限
    let huge = "b".repeat(66_000);
    let error = call_tool(
        "edit_file",
        root,
        json!({"path":"a.txt","old_text":"hi","new_text": huge}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("事件体积") || error.contains("65536"), "{error}");
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "hi world");
    // 敏感路径与缺失文件
    fs::write(root.join(".env"), "x").unwrap();
    assert!(call_tool(
        "edit_file",
        root,
        json!({"path":".env","old_text":"x","new_text":"y"}),
        false
    )
    .unwrap_err()
    .contains("敏感"));
    assert!(call_tool(
        "edit_file",
        root,
        json!({"path":"missing.txt","old_text":"x","new_text":"y"}),
        false
    )
    .is_err());
}

// ---------------------------------------------------------------------------
// create_directory
// ---------------------------------------------------------------------------

#[test]
fn create_directory_stepwise_checks_and_preview() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let preview = call_tool(
        "create_directory",
        root,
        json!({"path":"a/b/c","parents":true,"dry_run":true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["created"], false);
    assert_eq!(preview["created_paths"].as_array().unwrap().len(), 0);
    assert_eq!(preview["would_create"].as_array().unwrap().len(), 3);
    assert!(!root.join("a").exists());
    let error = call_tool(
        "create_directory",
        root,
        json!({"path":"a/b/c","parents":false}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("父目录"), "{error}");
    assert!(!root.join("a").exists());
    let created = call_tool(
        "create_directory",
        root,
        json!({"path":"a/b/c","parents":true}),
        false,
    )
    .unwrap();
    assert_eq!(created["created"], true);
    assert_eq!(created["already_exists"], false);
    let created_paths = created["created_paths"].as_array().unwrap();
    assert_eq!(created_paths.len(), 3);
    assert!(root.join("a/b/c").is_dir());
    let again = call_tool(
        "create_directory",
        root,
        json!({"path":"a/b/c","parents":true}),
        false,
    )
    .unwrap();
    assert_eq!(again["created"], false);
    assert_eq!(again["created_paths"].as_array().unwrap().len(), 0);
    assert_eq!(again["already_exists"], true);
    // 普通文件阻止创建
    fs::write(root.join("file.txt"), "x").unwrap();
    let error = call_tool(
        "create_directory",
        root,
        json!({"path":"file.txt"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("不是目录"), "{error}");
    let error = call_tool(
        "create_directory",
        root,
        json!({"path":"file.txt/sub","parents":true}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("不是目录"), "{error}");
    // 越界
    assert!(call_tool(
        "create_directory",
        root,
        json!({"path":"../escape"}),
        false
    )
    .unwrap_err()
    .contains("穿越") || {
        let error = call_tool("create_directory", root, json!({"path":"../escape"}), false)
            .unwrap_err();
        error.contains("路径")
    });
    // 敏感
    assert!(call_tool(
        "create_directory",
        root,
        json!({"path":".git"}),
        false
    )
    .unwrap_err()
    .contains("敏感"));
}

#[test]
fn create_directory_rejects_links_and_reports_partial_failure() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let target = root.join("real_target");
    fs::create_dir(&target).unwrap();
    let link = root.join("linkdir");
    if !make_dir_link(&link, &target) {
        eprintln!("跳过链接测试：当前环境无法创建目录链接/联接点");
        return;
    }
    let error = call_tool(
        "create_directory",
        root,
        json!({"path":"linkdir/newdir","parents":true}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("链接") || error.contains("重解析点"), "{error}");
    assert!(!target.join("newdir").exists());
    let error = call_tool(
        "create_directory",
        root,
        json!({"path":"linkdir"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("链接") || error.contains("重解析点"), "{error}");
    remove_dir_link(&link);

    // 部分失败：已建目录及其中其他进程内容不得被删除
    fs::create_dir_all(root.join("p1")).unwrap();
    fs::write(root.join("p1/other.txt"), "keep").unwrap();
    let error = with_create_failpoint(Some(1), || {
        call_tool(
            "create_directory",
            root,
            json!({"path":"p1/p2/p3","parents":true}),
            false,
        )
        .unwrap_err()
    });
    assert!(error.contains("unknown=true"), "{error}");
    assert!(error.contains("p2"), "{error}");
    assert!(root.join("p1/p2").is_dir());
    assert!(!root.join("p1/p2/p3").exists());
    assert_eq!(
        fs::read_to_string(root.join("p1/other.txt")).unwrap(),
        "keep"
    );

    // 幂等回执
    let log_dir = tempfile::tempdir().unwrap();
    with_operation_log(log_dir.path(), || {
        let call = with_event(
            make_call(root, "create_directory", json!({"path":"idem/dir","parents":true})),
            "op-cd-1",
        );
        let first = run_named("create_directory", root, &call, false).unwrap();
        assert_eq!(first["created"], true);
        let replay = run_named("create_directory", root, &call, false).unwrap();
        assert_eq!(first, replay);
        let different = with_event(
            make_call(root, "create_directory", json!({"path":"idem/other","parents":true})),
            "op-cd-1",
        );
        assert!(run_named("create_directory", root, &different, false)
            .unwrap_err()
            .contains("操作标识"));
    });
}

// ---------------------------------------------------------------------------
// move_file
// ---------------------------------------------------------------------------

#[test]
fn move_file_same_volume_overwrite_and_preview() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("src")).unwrap();
    fs::create_dir(root.join("dst")).unwrap();
    fs::write(root.join("src/a.txt"), "hello").unwrap();
    let moved = call_tool(
        "move_file",
        root,
        json!({"source":"src/a.txt","destination":"dst/b.txt"}),
        false,
    )
    .unwrap();
    assert_eq!(moved["kind"], "file");
    assert_eq!(moved["moved"], true);
    assert_eq!(moved["replaced"], false);
    assert!(!root.join("src/a.txt").exists());
    assert_eq!(fs::read_to_string(root.join("dst/b.txt")).unwrap(), "hello");
    // 目录重命名
    fs::create_dir(root.join("folder")).unwrap();
    fs::write(root.join("folder/inner.txt"), "in").unwrap();
    let moved_dir = call_tool(
        "move_file",
        root,
        json!({"source":"folder","destination":"renamed"}),
        false,
    )
    .unwrap();
    assert_eq!(moved_dir["kind"], "directory");
    assert!(root.join("renamed/inner.txt").is_file());
    assert!(!root.join("folder").exists());
    // 覆盖预览与禁止覆盖目录
    fs::write(root.join("x.txt"), "x").unwrap();
    fs::write(root.join("y.txt"), "y").unwrap();
    let preview = call_tool(
        "move_file",
        root,
        json!({"source":"x.txt","destination":"y.txt","overwrite":true,"dry_run":true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["moved"], false);
    assert_eq!(preview["will_replace"], true);
    assert_eq!(preview["replaced"], false);
    assert_eq!(preview["replaced_files"], json!([normalize(&root.join("y.txt").canonicalize().unwrap())]));
    assert_eq!(fs::read_to_string(root.join("x.txt")).unwrap(), "x");
    assert_eq!(fs::read_to_string(root.join("y.txt")).unwrap(), "y");
    let replaced = call_tool(
        "move_file",
        root,
        json!({"source":"x.txt","destination":"y.txt","overwrite":true}),
        false,
    )
    .unwrap();
    assert_eq!(replaced["replaced"], true);
    assert_eq!(fs::read_to_string(root.join("y.txt")).unwrap(), "x");
    assert!(!root.join("x.txt").exists());
    fs::create_dir(root.join("dir_target")).unwrap();
    fs::write(root.join("z.txt"), "z").unwrap();
    let error = call_tool(
        "move_file",
        root,
        json!({"source":"z.txt","destination":"dir_target","overwrite":true}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("不能覆盖已有目录"), "{error}");
    assert_eq!(fs::read_to_string(root.join("z.txt")).unwrap(), "z");
    let error = call_tool(
        "move_file",
        root,
        json!({"source":"z.txt","destination":"no/such/z.txt"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("父目录"), "{error}");
    fs::write(root.join(".env"), "secret").unwrap();
    assert!(call_tool(
        "move_file",
        root,
        json!({"source":".env","destination":"plain.txt"}),
        false
    )
    .unwrap_err()
    .contains("敏感"));
    assert!(call_tool(
        "move_file",
        root,
        json!({"source":"z.txt","destination":".env"}),
        false
    )
    .unwrap_err()
    .contains("敏感"));
    assert!(call_tool(
        "move_file",
        root,
        json!({"source":"z.txt","destination":"../outside.txt"}),
        false
    )
    .is_err());
}

#[test]
fn move_file_subtree_case_cross_volume_and_replay() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("tree/sub")).unwrap();
    let error = call_tool(
        "move_file",
        root,
        json!({"source":"tree","destination":"tree/sub/moved"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("自身子树"), "{error}");
    assert!(root.join("tree/sub").is_dir());

    // Windows 大小写重命名
    #[cfg(windows)]
    {
        fs::write(root.join("Case.txt"), "hi").unwrap();
        let result = call_tool(
            "move_file",
            root,
            json!({"source":"Case.txt","destination":"case.txt"}),
            false,
        )
        .unwrap();
        assert_eq!(result["moved"], true);
        assert_eq!(fs::read_to_string(root.join("case.txt")).unwrap(), "hi");
        let names: Vec<String> = fs::read_dir(root)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"case.txt".to_string()), "{names:?}");
        assert!(!names.contains(&"Case.txt".to_string()), "{names:?}");
    }

    // 跨卷：完全访问下不同盘符明确返回 cross_volume_unsupported
    fs::write(root.join("vol.txt"), "v").unwrap();
    let outside_drive = if normalize(&root.canonicalize().unwrap())
        .to_ascii_lowercase()
        .starts_with("c:")
    {
        "Z:\\missing\\vol.txt"
    } else {
        "C:\\missing\\vol.txt"
    };
    let error = call_tool(
        "move_file",
        root,
        json!({"source":"vol.txt","destination": outside_drive}),
        true,
    )
    .unwrap_err();
    assert!(error.contains("cross_volume_unsupported"), "{error}");
    assert!(root.join("vol.txt").exists());

    // 完全访问允许移动到工作区外
    let other = tempfile::tempdir().unwrap();
    let dest = normalize(&other.path().canonicalize().unwrap().join("moved.txt"));
    let moved = call_tool(
        "move_file",
        root,
        json!({"source":"vol.txt","destination": dest}),
        true,
    )
    .unwrap();
    assert_eq!(moved["moved"], true);
    assert!(other.path().join("moved.txt").exists());

    // 幂等回执：源已不存在时同 operation_id 返回原回执
    let log_dir = tempfile::tempdir().unwrap();
    with_operation_log(log_dir.path(), || {
        fs::write(root.join("op-src.txt"), "op").unwrap();
        let call = with_event(
            make_call(root, "move_file", json!({"source":"op-src.txt","destination":"op-dst.txt"})),
            "op-move-1",
        );
        let first = run_named("move_file", root, &call, false).unwrap();
        let replay = run_named("move_file", root, &call, false).unwrap();
        assert_eq!(first, replay);
        assert_eq!(fs::read_to_string(root.join("op-dst.txt")).unwrap(), "op");
    });
}

// ---------------------------------------------------------------------------
// delete_file
// ---------------------------------------------------------------------------

#[test]
fn delete_file_protected_paths_and_missing_target() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // 保护用例全部使用拒绝型后端，避免任何代码缺陷造成真实删除。
    with_recycle_backend(mock_recycle_fail, || {
        let error = call_tool("delete_file", root, json!({"path":"."}), false).unwrap_err();
        assert!(
            error.contains("受保护") && error.contains("工作区根"),
            "{error}"
        );
        let absolute_root = normalize(&root.canonicalize().unwrap());
        let full_root = call_tool(
            "delete_file",
            root,
            json!({"path": absolute_root}),
            true,
        )
        .unwrap_err();
        assert!(full_root.contains("受保护"), "{full_root}");
        #[cfg(windows)]
        {
            let system_drive = env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
            let drive_root = format!("{system_drive}\\");
            let error = call_tool("delete_file", root, json!({"path": drive_root}), true)
                .unwrap_err();
            assert!(
                error.contains("系统保护路径") && error.contains("磁盘根目录"),
                "{error}"
            );
            if let Ok(home) = home_candidate() {
                let home = home.canonicalize().unwrap_or(home);
                let error = call_tool(
                    "delete_file",
                    root,
                    json!({"path": normalize(&home)}),
                    true,
                )
                .unwrap_err();
                assert!(
                    error.contains("受保护") && error.contains("主目录"),
                    "{error}"
                );
                if let Some(parent) = home.parent() {
                    let error = call_tool(
                        "delete_file",
                        root,
                        json!({"path": normalize(parent)}),
                        true,
                    )
                    .unwrap_err();
                    assert!(error.contains("受保护"), "{error}");
                }
            }
            for var in ["APPDATA", "LOCALAPPDATA"] {
                if let Some(base) = env::var_os(var) {
                    let config_dir = PathBuf::from(base).join("top.ihub.agents.desktop");
                    let error = call_tool(
                        "delete_file",
                        root,
                        json!({"path": normalize(&config_dir)}),
                        true,
                    )
                    .unwrap_err();
                    assert!(error.contains("受保护"), "{error}");
                }
            }
        }
        fs::write(root.join(".env"), "secret").unwrap();
        let error = call_tool("delete_file", root, json!({"path":".env"}), false).unwrap_err();
        assert!(error.contains("敏感"), "{error}");
        assert!(root.join(".env").exists());
        let error = call_tool("delete_file", root, json!({"path":"missing.txt"}), false)
            .unwrap_err();
        assert!(error.contains("未找到"), "{error}");
    });
}

#[test]
fn delete_file_preview_recursive_links_and_replay() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("f.txt"), "data").unwrap();
    // 预览不调用后端
    with_recycle_backend(mock_recycle_fail, || {
        let preview = call_tool(
            "delete_file",
            root,
            json!({"path":"f.txt","dry_run":true}),
            false,
        )
        .unwrap();
        assert_eq!(preview["recycled"], false);
        assert_eq!(preview["kind"], "file");
        assert_eq!(preview["affected_count"], 1);
        assert!(root.join("f.txt").exists());
    });
    fs::create_dir(root.join("empty_dir")).unwrap();
    let preview = with_recycle_backend(mock_recycle_fail, || {
        call_tool(
            "delete_file",
            root,
            json!({"path":"empty_dir","dry_run":true}),
            false,
        )
        .unwrap()
    });
    assert_eq!(preview["kind"], "directory");
    assert_eq!(preview["affected_count"], 1);

    fs::create_dir_all(root.join("nonempty/sub")).unwrap();
    fs::write(root.join("nonempty/a.txt"), "a").unwrap();
    fs::write(root.join("nonempty/sub/b.txt"), "b").unwrap();
    let error = call_tool(
        "delete_file",
        root,
        json!({"path":"nonempty"}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("recursive"), "{error}");
    assert!(root.join("nonempty/a.txt").exists());
    let preview = with_recycle_backend(mock_recycle_fail, || {
        call_tool(
            "delete_file",
            root,
            json!({"path":"nonempty","recursive":true,"dry_run":true}),
            false,
        )
        .unwrap()
    });
    assert_eq!(preview["affected_count"], 4);
    assert_eq!(preview["affected_count_is_lower_bound"], false);

    // 递归预检遇到链接直接拒绝
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("keep.txt"), "keep").unwrap();
    #[cfg(windows)]
    {
        let link = root.join("nonempty/linked");
        if make_dir_link(&link, outside.path()) {
            for dry_run in [true, false] {
                let error = with_recycle_backend(mock_recycle_fail, || {
                    call_tool(
                        "delete_file",
                        root,
                        json!({"path":"nonempty","recursive":true,"dry_run":dry_run}),
                        false,
                    )
                    .unwrap_err()
                });
                assert!(error.contains("链接") || error.contains("重解析点"), "{error}");
                assert!(root.join("nonempty/a.txt").exists());
                assert!(outside.path().join("keep.txt").exists());
            }
            remove_dir_link(&link);
        } else {
            eprintln!("跳过递归链接测试：当前环境无法创建目录链接/联接点");
        }
    }

    // 模拟回收成功与幂等回执
    let log_dir = tempfile::tempdir().unwrap();
    with_operation_log(log_dir.path(), || {
        with_recycle_backend(mock_recycle_rename, || {
            let call = with_event(
                make_call(root, "delete_file", json!({"path":"nonempty","recursive":true})),
                "op-del-1",
            );
            let first = run_named("delete_file", root, &call, false).unwrap();
            assert_eq!(first["recycled"], true);
            assert_eq!(first["kind"], "directory");
            assert_eq!(first["affected_count"], 4);
            assert!(!root.join("nonempty").exists());
            let replay = run_named("delete_file", root, &call, false).unwrap();
            assert_eq!(first, replay);
            // 目标缺失且无操作记录时返回未找到
            let error = call_tool(
                "delete_file",
                root,
                json!({"path":"nonempty","recursive":true}),
                false,
            )
            .unwrap_err();
            assert!(error.contains("未找到"), "{error}");
        });
    });

    // 单文件模拟回收
    with_recycle_backend(mock_recycle_rename, || {
        let result = call_tool("delete_file", root, json!({"path":"f.txt"}), false).unwrap();
        assert_eq!(result["recycled"], true);
        assert_eq!(result["affected_count"], 1);
        assert!(!root.join("f.txt").exists());
    });
}

#[test]
fn delete_file_failure_never_falls_back_to_permanent_delete() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("keep.txt"), "precious").unwrap();
    with_recycle_backend(mock_recycle_fail, || {
        let error = call_tool("delete_file", root, json!({"path":"keep.txt"}), false)
            .unwrap_err();
        assert!(
            error.contains("回收站") || error.contains("永久删除"),
            "{error}"
        );
        assert_eq!(
            fs::read_to_string(root.join("keep.txt")).unwrap(),
            "precious"
        );
    });
    // 后端宣称成功但目标仍在：按 unknown 处理
    with_recycle_backend(mock_recycle_noop, || {
        let error = call_tool("delete_file", root, json!({"path":"keep.txt"}), false)
            .unwrap_err();
        assert!(error.contains("unknown=true"), "{error}");
        assert!(root.join("keep.txt").exists());
    });
    // 预检与执行之间目标身份变化时拒绝
    *DELETE_MUTATE.lock().unwrap() = Some((root.join("keep.txt"), b"changed".to_vec()));
    let error = with_delete_verify_hook(Some(apply_delete_mutation), || {
        with_recycle_backend(mock_recycle_fail, || {
            call_tool("delete_file", root, json!({"path":"keep.txt"}), false).unwrap_err()
        })
    });
    *DELETE_MUTATE.lock().unwrap() = None;
    assert!(error.contains("身份已变化"), "{error}");
    assert_eq!(fs::read_to_string(root.join("keep.txt")).unwrap(), "changed");
}

#[test]
fn delete_file_real_recycle_safety_or_untouched() {
    // 真实回收仅针对临时目录中专门生成的测试文件；失败时绝不能永久删除。
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let file = root.join("recycle-me.txt");
    fs::write(&file, "recycle me").unwrap();
    let result = call_tool("delete_file", root, json!({"path":"recycle-me.txt"}), false);
    match result {
        Ok(value) => {
            assert_eq!(value["recycled"], true);
            assert!(!file.exists());
        }
        Err(error) => {
            assert!(file.exists(), "回收失败时目标不应被永久删除：{error}");
            eprintln!("真实回收站不可用（符合安全要求，目标保留）：{error}");
        }
    }
}

// ---------------------------------------------------------------------------
// apply_patch
// ---------------------------------------------------------------------------

#[test]
fn apply_patch_preview_apply_and_format_preservation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("src")).unwrap();
    let original = [b"\xEF\xBB\xBF".as_slice(), b"line1\r\nline2\r\nline3\r\n"].concat();
    fs::write(root.join("src/app.ts"), &original).unwrap();
    let patch = "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,3 @@\n line1\n-line2\n+LINE2\n line3\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": patch, "dry_run": true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["applied"], false);
    assert_eq!(preview["dry_run"], true);
    assert_eq!(preview["conflicts"].as_array().unwrap().len(), 0);
    assert_eq!(preview["files"][0]["path"], "src/app.ts");
    assert_eq!(preview["files"][0]["action"], "modify");
    assert_eq!(preview["files"][0]["added"], 1);
    assert_eq!(preview["files"][0]["removed"], 1);
    assert!(preview["files"][0]["version_after"].is_string());
    assert_eq!(fs::read(root.join("src/app.ts")).unwrap(), original);

    let applied = call_tool("apply_patch", root, json!({"patch": patch}), false).unwrap();
    assert_eq!(applied["applied"], true);
    assert_eq!(applied["conflicts"].as_array().unwrap().len(), 0);
    assert_eq!(applied["files"][0]["version_after"], preview["files"][0]["version_after"]);
    let expected = [b"\xEF\xBB\xBF".as_slice(), b"line1\r\nLINE2\r\nline3\r\n"].concat();
    assert_eq!(fs::read(root.join("src/app.ts")).unwrap(), expected);

    // 新增文件与 /dev/null 标志
    fs::create_dir_all(root.join("docs")).unwrap();
    let add_patch = "--- /dev/null\n+++ b/docs/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n";
    let add_preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": add_patch, "dry_run": true}),
        false,
    )
    .unwrap();
    assert_eq!(add_preview["files"][0]["action"], "add");
    assert_eq!(add_preview["files"][0]["added"], 2);
    assert_eq!(add_preview["files"][0]["removed"], 0);
    assert!(!root.join("docs/new.txt").exists());
    call_tool("apply_patch", root, json!({"patch": add_patch}), false).unwrap();
    assert_eq!(fs::read(root.join("docs/new.txt")).unwrap(), b"hello\nworld\n");

    // base_dir
    fs::create_dir_all(root.join("base")).unwrap();
    fs::write(root.join("base/x.txt"), "old\n").unwrap();
    fs::write(root.join("x.txt"), "root\n").unwrap();
    let base_patch = "--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-old\n+new\n";
    call_tool(
        "apply_patch",
        root,
        json!({"patch": base_patch, "base_dir": "base"}),
        false,
    )
    .unwrap();
    assert_eq!(fs::read_to_string(root.join("base/x.txt")).unwrap(), "new\n");
    assert_eq!(fs::read_to_string(root.join("x.txt")).unwrap(), "root\n");
}

#[test]
fn apply_patch_validation_limits_and_rejections() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("a.txt"), "x\n").unwrap();
    let valid = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n";
    // 路径校验
    for bad in [
        "--- a/../escape.txt\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+x\n".to_string(),
        "--- /abs.txt\n+++ /abs.txt\n@@ -0,0 +1 @@\n+x\n".to_string(),
        "--- a/sub\\file.txt\n+++ b/sub\\file.txt\n@@ -0,0 +1 @@\n+x\n".to_string(),
    ] {
        let error = call_tool("apply_patch", root, json!({"patch": bad}), true).unwrap_err();
        assert!(
            error.contains("相对路径") || error.contains("穿越") || error.contains("空分量"),
            "{error}"
        );
    }
    // 修改敏感路径
    fs::write(root.join(".env"), "x\n").unwrap();
    let sensitive = "--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-x\n+y\n";
    let error = call_tool("apply_patch", root, json!({"patch": sensitive}), false)
        .unwrap_err();
    assert!(error.contains("敏感"), "{error}");
    // 删除、权限、重命名、二进制补丁被拒
    for (patch, expected) in [
        (
            "--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
            "不支持删除",
        ),
        ("--- a/a.txt\n+++ b/a.txt\nold mode 100644\nnew mode 100755\n", "权限"),
        (
            "diff --git a/a.txt b/b.txt\nrename from a.txt\nrename to b.txt\n",
            "重命名",
        ),
        ("GIT binary patch\nliteral 0\n", "二进制"),
    ] {
        let error = call_tool("apply_patch", root, json!({"patch": patch}), true).unwrap_err();
        assert!(error.contains(expected), "{patch} => {error}");
    }
    // 原文件非法 UTF-8
    fs::write(root.join("bin.dat"), [0xFFu8, 0xFE, 0x00]).unwrap();
    let binary_target = "--- a/bin.dat\n+++ b/bin.dat\n@@ -1 +1 @@\n-x\n+y\n";
    let error = call_tool("apply_patch", root, json!({"patch": binary_target}), false)
        .unwrap_err();
    assert!(error.contains("编码") || error.contains("二进制"), "{error}");
    // 新增目标已存在、缺少父目录
    let add_existing = "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n";
    let error = call_tool("apply_patch", root, json!({"patch": add_existing}), false)
        .unwrap_err();
    assert!(error.contains("已存在"), "{error}");
    let add_missing_parent = "--- /dev/null\n+++ b/nope/a.txt\n@@ -0,0 +1 @@\n+x\n";
    let error = call_tool(
        "apply_patch",
        root,
        json!({"patch": add_missing_parent}),
        false,
    )
    .unwrap_err();
    assert!(error.contains("父目录") || error.contains("create_directory"), "{error}");
    // 超过 20 个文件
    let mut many = String::new();
    for index in 0..21 {
        many.push_str(&format!(
            "--- a/f{index}.txt\n+++ b/f{index}.txt\n@@ -0,0 +1 @@\n+x\n"
        ));
    }
    let error = call_tool("apply_patch", root, json!({"patch": many}), false).unwrap_err();
    assert!(error.contains("20"), "{error}");
    // 超过 40 KiB 补丁
    let oversize = valid.to_string() + &" ".repeat(41 * 1024);
    let error = call_tool("apply_patch", root, json!({"patch": oversize}), false).unwrap_err();
    assert!(error.contains("40") || error.contains("上限"), "{error}");
    // 补丁原文小于 40 KiB，但 JSON 转义（每个引号翻倍）后事件超过 65,536 字节
    let escaped = "\"".repeat(35_000);
    let error = call_tool("apply_patch", root, json!({"patch": escaped}), true).unwrap_err();
    assert!(error.contains("事件体积"), "{error}");
    // 正常补丁仍可应用
    call_tool("apply_patch", root, json!({"patch": valid}), false).unwrap();
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "y\n");
}

#[test]
fn apply_patch_conflicts_zero_writes_and_external_change_recheck() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("good.txt"), "hello\nworld\n").unwrap();
    fs::write(root.join("bad.txt"), "alpha\nbeta\n").unwrap();
    let patch = "--- a/good.txt\n+++ b/good.txt\n@@ -1,2 +1,2 @@\n-hello\n+HELLO\n world\n--- a/bad.txt\n+++ b/bad.txt\n@@ -1,2 +1,2 @@\n-gamma\n+GAMMA\n beta\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": patch, "dry_run": true}),
        false,
    )
    .unwrap();
    assert_eq!(preview["applied"], false);
    let conflicts = preview["conflicts"].as_array().unwrap();
    assert!(!conflicts.is_empty());
    assert_eq!(conflicts[0]["path"], "bad.txt");
    assert_eq!(conflicts[0]["block"], 1);
    assert_eq!(conflicts[0]["line"], 1);
    assert_eq!(fs::read_to_string(root.join("good.txt")).unwrap(), "hello\nworld\n");
    assert_eq!(fs::read_to_string(root.join("bad.txt")).unwrap(), "alpha\nbeta\n");

    let error = call_tool("apply_patch", root, json!({"patch": patch}), false).unwrap_err();
    assert!(error.contains("bad.txt") && error.contains("第 1 块"), "{error}");
    assert!(error.contains("未写入"), "{error}");
    assert_eq!(fs::read_to_string(root.join("good.txt")).unwrap(), "hello\nworld\n");
    assert_eq!(fs::read_to_string(root.join("bad.txt")).unwrap(), "alpha\nbeta\n");

    // 重叠修改块冲突定位
    fs::write(root.join("ov.txt"), "a\nb\n").unwrap();
    let overlap = "--- a/ov.txt\n+++ b/ov.txt\n@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -2 +2 @@\n-b\n+B\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": overlap, "dry_run": true}),
        false,
    )
    .unwrap();
    let conflicts = preview["conflicts"].as_array().unwrap();
    assert!(conflicts.iter().any(|c| c["block"] == 2 && c["reason"].as_str().unwrap().contains("重叠")), "{conflicts:?}");
    assert_eq!(fs::read_to_string(root.join("ov.txt")).unwrap(), "a\nb\n");
    // 行号越界与新文件起始行号不一致
    let out_of_range = "--- a/ov.txt\n+++ b/ov.txt\n@@ -10 +10 @@\n-a\n+A\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": out_of_range, "dry_run": true}),
        false,
    )
    .unwrap();
    assert!(preview["conflicts"][0]["reason"]
        .as_str()
        .unwrap()
        .contains("行号越界"));
    let bad_start = "--- a/ov.txt\n+++ b/ov.txt\n@@ -1 +5 @@\n-a\n+A\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": bad_start, "dry_run": true}),
        false,
    )
    .unwrap();
    assert!(preview["conflicts"][0]["reason"]
        .as_str()
        .unwrap()
        .contains("起始行号不一致"));
    // 大小写别名冲突（Windows 文件系统大小写不敏感，必须先拦截）
    fs::write(root.join("Alias.txt"), "a\n").unwrap();
    let alias_patch = "--- a/Alias.txt\n+++ b/Alias.txt\n@@ -1 +1 @@\n-a\n+b\n--- a/alias.txt\n+++ b/alias.txt\n@@ -1 +1 @@\n-a\n+c\n";
    let preview = call_tool(
        "apply_patch",
        root,
        json!({"patch": alias_patch, "dry_run": true}),
        false,
    )
    .unwrap();
    assert!(preview["conflicts"][0]["reason"]
        .as_str()
        .unwrap()
        .contains("大小写别名"), "{preview}");
    let error = call_tool("apply_patch", root, json!({"patch": alias_patch}), false)
        .unwrap_err();
    assert!(error.contains("别名") || error.contains("冲突"), "{error}");
    assert_eq!(fs::read_to_string(root.join("Alias.txt")).unwrap(), "a\n");

    // 提交前版本复核：计划后在替换前发生外部修改 -> 零落盘
    fs::write(root.join("recheck1.txt"), "one\n").unwrap();
    fs::write(root.join("recheck2.txt"), "two\n").unwrap();
    let recheck_patch = "--- a/recheck1.txt\n+++ b/recheck1.txt\n@@ -1 +1 @@\n-one\n+ONE\n--- a/recheck2.txt\n+++ b/recheck2.txt\n@@ -1 +1 @@\n-two\n+TWO\n";
    *PATCH_MUTATE.lock().unwrap() = Some((root.join("recheck1.txt"), b"external\n".to_vec()));
    let error = with_patch_hook(
        PatchHook {
            before_commit: Some(apply_external_mutation),
            ..PatchHook::default()
        },
        || call_tool("apply_patch", root, json!({"patch": recheck_patch}), false),
    )
    .unwrap_err();
    *PATCH_MUTATE.lock().unwrap() = None;
    assert!(error.contains("提交前") || error.contains("外部修改"), "{error}");
    assert_eq!(fs::read_to_string(root.join("recheck1.txt")).unwrap(), "external\n");
    assert_eq!(fs::read_to_string(root.join("recheck2.txt")).unwrap(), "two\n");
}

#[test]
fn apply_patch_trailing_newline_semantics() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("no_nl.txt"), "a\nb").unwrap();
    let patch = "--- a/no_nl.txt\n+++ b/no_nl.txt\n@@ -2 +2 @@\n-b\n\\ No newline at end of file\n+B\n\\ No newline at end of file\n";
    call_tool("apply_patch", root, json!({"patch": patch}), false).unwrap();
    assert_eq!(fs::read(root.join("no_nl.txt")).unwrap(), b"a\nB");

    fs::write(root.join("with_nl.txt"), "a\nb\n").unwrap();
    let patch_nl = "--- a/with_nl.txt\n+++ b/with_nl.txt\n@@ -2 +2 @@\n-b\n+B\n";
    call_tool("apply_patch", root, json!({"patch": patch_nl}), false).unwrap();
    assert_eq!(fs::read(root.join("with_nl.txt")).unwrap(), b"a\nB\n");

    // 在末尾追加无换行的新行
    fs::write(root.join("append.txt"), "a\n").unwrap();
    let append_patch = "--- a/append.txt\n+++ b/append.txt\n@@ -1 +1,2 @@\n a\n+b\n\\ No newline at end of file\n";
    call_tool("apply_patch", root, json!({"patch": append_patch}), false).unwrap();
    assert_eq!(fs::read(root.join("append.txt")).unwrap(), b"a\nb");

    // 新增文件末尾无换行
    let add_no_nl = "--- /dev/null\n+++ b/only.txt\n@@ -0,0 +1 @@\n+only\n\\ No newline at end of file\n";
    call_tool("apply_patch", root, json!({"patch": add_no_nl}), false).unwrap();
    assert_eq!(fs::read(root.join("only.txt")).unwrap(), b"only");
}

#[test]
fn apply_patch_rollback_rollback_failure_and_operation_log() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let log_dir = tempfile::tempdir().unwrap();
    let patch = "--- a/f1.txt\n+++ b/f1.txt\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n--- a/f2.txt\n+++ b/f2.txt\n@@ -1,2 +1,2 @@\n-alpha\n+ALPHA\n beta\n";
    with_operation_log(log_dir.path(), || {
        // 中途失败后成功回滚：两文件保持原样，记录清理后可重试
        fs::write(root.join("f1.txt"), "one\ntwo\n").unwrap();
        fs::write(root.join("f2.txt"), "alpha\nbeta\n").unwrap();
        let call = with_event(
            make_call(root, "apply_patch", json!({"patch": patch})),
            "op-patch-rollback",
        );
        let error = with_patch_hook(
            PatchHook {
                replace_at: Some(1),
                ..PatchHook::default()
            },
            || run_named("apply_patch", root, &call, false),
        )
        .unwrap_err();
        assert!(error.contains("已回滚") && error.contains("f1.txt"), "{error}");
        assert!(!error.contains("unknown=true"), "{error}");
        assert_eq!(fs::read_to_string(root.join("f1.txt")).unwrap(), "one\ntwo\n");
        assert_eq!(fs::read_to_string(root.join("f2.txt")).unwrap(), "alpha\nbeta\n");
        // 记录已清理，同 operation_id 可重新执行
        let applied = run_named("apply_patch", root, &call, false).unwrap();
        assert_eq!(applied["applied"], true);
        assert_eq!(fs::read_to_string(root.join("f1.txt")).unwrap(), "ONE\ntwo\n");
        assert_eq!(fs::read_to_string(root.join("f2.txt")).unwrap(), "ALPHA\nbeta\n");

        // 回滚失败：保留已应用内容、记录 unknown 且后续不再自动重放
        fs::write(root.join("f1.txt"), "one\ntwo\n").unwrap();
        fs::write(root.join("f2.txt"), "alpha\nbeta\n").unwrap();
        let failing = with_event(
            make_call(root, "apply_patch", json!({"patch": patch})),
            "op-patch-manual",
        );
        let error = with_patch_hook(
            PatchHook {
                replace_at: Some(1),
                rollback_at: Some(0),
                ..PatchHook::default()
            },
            || run_named("apply_patch", root, &failing, false),
        )
        .unwrap_err();
        assert!(error.contains("unknown=true"), "{error}");
        assert!(error.contains("需人工处理") && error.contains("f1.txt"), "{error}");
        assert_eq!(fs::read_to_string(root.join("f1.txt")).unwrap(), "ONE\ntwo\n");
        assert_eq!(fs::read_to_string(root.join("f2.txt")).unwrap(), "alpha\nbeta\n");
        let retry = run_named("apply_patch", root, &failing, false).unwrap_err();
        assert!(retry.contains("unknown=true") && retry.contains("不会自动重放"), "{retry}");
        assert_eq!(fs::read_to_string(root.join("f1.txt")).unwrap(), "ONE\ntwo\n");
        assert_eq!(fs::read_to_string(root.join("f2.txt")).unwrap(), "alpha\nbeta\n");
    });
}

#[test]
fn apply_patch_idempotent_receipt_with_same_operation_id() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let log_dir = tempfile::tempdir().unwrap();
    fs::write(root.join("p.txt"), "before\n").unwrap();
    let patch = "--- a/p.txt\n+++ b/p.txt\n@@ -1 +1 @@\n-before\n+after\n";
    with_operation_log(log_dir.path(), || {
        let call = with_event(
            make_call(root, "apply_patch", json!({"patch": patch})),
            "op-patch-idem",
        );
        let first = run_named("apply_patch", root, &call, false).unwrap();
        assert_eq!(first["applied"], true);
        let second = run_named("apply_patch", root, &call, false).unwrap();
        assert_eq!(first, second);
        assert_eq!(fs::read_to_string(root.join("p.txt")).unwrap(), "after\n");
        let different = with_event(
            make_call(
                root,
                "apply_patch",
                json!({"patch": "--- a/p.txt\n+++ b/p.txt\n@@ -1 +1 @@\n-after\n+other\n"}),
            ),
            "op-patch-idem",
        );
        assert!(run_named("apply_patch", root, &different, false)
            .unwrap_err()
            .contains("操作标识"));
    });
}
