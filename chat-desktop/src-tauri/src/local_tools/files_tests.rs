use super::files;
use super::paths;
use super::registry::{Context, Risk, Tool};
use super::search;
use super::*;

fn all_tools() -> Vec<Tool> {
    files::tools().into_iter().chain(search::tools()).collect()
}

fn run_tool(name: &str, root: &Path, args: Value, full: bool) -> Result<Value> {
    let tool = all_tools()
        .into_iter()
        .find(|tool| tool.name == name)
        .expect("工具未注册");
    let raw_path = args
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let resolved = if raw_path.is_empty() || full {
        None
    } else {
        paths::resolve(root, &raw_path, false, false).ok()
    };
    let workspace = normalize(&root.canonicalize().unwrap());
    let call = Call {
        name: name.to_owned(),
        arguments: args,
        mode: if full {
            "full_access".to_owned()
        } else {
            "auto_review".to_owned()
        },
        workspace,
        revision: Some(tool.revision.to_owned()),
        tool_call_id: Some("call_test".to_owned()),
        event_id: None,
        manifest_digest: Some("sha256:test".to_owned()),
        risk: Some("read".to_owned()),
    };
    let ctx = Context {
        root,
        path: resolved.as_deref(),
        call: &call,
        full,
        before: None,
    };
    (tool.execute)(&ctx)
}

fn write_text(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn write_bytes(root: &Path, rel: &str, content: &[u8]) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn entry_paths(data: &Value) -> Vec<String> {
    data["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn tool_definitions_are_strict_and_versioned() {
    let list = all_tools();
    let mut names: Vec<&str> = list.iter().map(|tool| tool.name).collect();
    names.sort();
    assert_eq!(
        names,
        vec![
            "file_info",
            "list_directory",
            "read_file",
            "search_content",
            "search_files"
        ]
    );
    for tool in &list {
        assert_eq!(tool.risk, Risk::Read, "{}", tool.name);
        assert_eq!(tool.execution, "desktop");
        assert_eq!(tool.revision, "2", "{}", tool.name);
        assert_eq!(tool.supported_modes.len(), 3);
        assert!(!tool.description.is_empty());
        let schema = &tool.parameters;
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        let required = schema["required"].as_array().unwrap();
        assert!(required.iter().any(|value| value == "path"));
        assert!(!schema["properties"]["path"].is_null());
    }
    let dir = tempfile::tempdir().unwrap();
    write_text(dir.path(), "a.txt", "hello");
    for (name, mut args) in [
        ("list_directory", json!({"path": "."})),
        ("read_file", json!({"path": "a.txt"})),
        ("file_info", json!({"path": "a.txt"})),
        ("search_files", json!({"path": ".", "query": "a"})),
        ("search_content", json!({"path": ".", "query": "hello"})),
    ] {
        args["unknown_field"] = json!(true);
        let error = run_tool(name, dir.path(), args, false).unwrap_err();
        assert!(error.contains("未知参数"), "{name}: {error}");
    }
}

#[test]
fn file_info_reports_fields_and_null_semantics() {
    let dir = tempfile::tempdir().unwrap();
    write_text(dir.path(), "note.txt", "abc");
    write_text(dir.path(), "README", "hi");
    fs::create_dir(dir.path().join("sub")).unwrap();

    let note = run_tool(
        "file_info",
        dir.path(),
        json!({"path": "note.txt"}),
        false,
    )
    .unwrap();
    let expected = dir.path().join("note.txt").canonicalize().unwrap();
    assert_eq!(note["path"].as_str().unwrap(), normalize(&expected));
    assert_eq!(note["directory"], false);
    assert_eq!(note["bytes"], 3);
    let meta = fs::metadata(&expected).unwrap();
    let modified = meta
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert_eq!(note["modified"].as_u64().unwrap(), modified);
    assert_eq!(note["kind"], "file");
    assert_eq!(note["extension"], "txt");
    assert_eq!(note["readonly"], false);
    assert!(note["created"].is_null() || note["created"].is_u64());
    assert!(!note["version"].as_str().unwrap().is_empty());

    let readme = run_tool("file_info", dir.path(), json!({"path": "README"}), false).unwrap();
    assert!(readme["extension"].is_null());

    let sub = run_tool("file_info", dir.path(), json!({"path": "sub"}), false).unwrap();
    assert_eq!(sub["directory"], true);
    assert_eq!(sub["kind"], "directory");
    assert!(sub["extension"].is_null());
    assert_eq!(
        sub["bytes"].as_u64().unwrap(),
        fs::metadata(dir.path().join("sub")).unwrap().len()
    );
    assert!(!sub["version"].as_str().unwrap().is_empty());

    // readonly 字段
    let note_path = dir.path().join("note.txt");
    let mut perms = fs::metadata(&note_path).unwrap().permissions();
    perms.set_readonly(true);
    fs::set_permissions(&note_path, perms).unwrap();
    let readonly = run_tool(
        "file_info",
        dir.path(),
        json!({"path": "note.txt"}),
        false,
    )
    .unwrap();
    assert_eq!(readonly["readonly"], true);
    let mut perms = fs::metadata(&note_path).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    fs::set_permissions(&note_path, perms).unwrap();

    // 不存在与不可访问分别处理
    let missing = run_tool("file_info", dir.path(), json!({"path": "missing.txt"}), false)
        .unwrap_err();
    assert!(missing.contains("不存在"), "{missing}");

    // 敏感路径：存在与不存在返回同样错误，不泄露状态
    write_text(dir.path(), ".env", "secret");
    let sensitive_existing =
        run_tool("file_info", dir.path(), json!({"path": ".env"}), false).unwrap_err();
    let sensitive_missing =
        run_tool("file_info", dir.path(), json!({"path": ".env.local"}), false).unwrap_err();
    assert!(sensitive_existing.contains("敏感"), "{sensitive_existing}");
    assert_eq!(sensitive_existing, sensitive_missing);

    // 受限模式不得泄露工作区外文件是否存在
    let outside = tempfile::tempdir().unwrap();
    write_text(outside.path(), "outside.txt", "x");
    let existing_path = normalize(&outside.path().join("outside.txt").canonicalize().unwrap());
    let missing_path = normalize(&outside.path().join("nope.txt"));
    let existing = run_tool(
        "file_info",
        dir.path(),
        json!({"path": existing_path}),
        false,
    )
    .unwrap_err();
    let absent = run_tool(
        "file_info",
        dir.path(),
        json!({"path": missing_path}),
        false,
    )
    .unwrap_err();
    assert_eq!(existing, absent);
    // 完全访问下允许读取工作区外普通路径
    let full = run_tool(
        "file_info",
        dir.path(),
        json!({"path": existing_path}),
        true,
    )
    .unwrap();
    assert_eq!(full["kind"], "file");
}

#[test]
fn file_info_rejects_links_when_supported() {
    let dir = tempfile::tempdir().unwrap();
    write_text(dir.path(), "origin.txt", "abc");
    #[cfg(windows)]
    let created = std::os::windows::fs::symlink_file(
        dir.path().join("origin.txt"),
        dir.path().join("link.txt"),
    )
    .is_ok();
    #[cfg(not(windows))]
    let created = std::os::unix::fs::symlink(
        dir.path().join("origin.txt"),
        dir.path().join("link.txt"),
    )
    .is_ok();
    if !created {
        return;
    }
    let error = run_tool("file_info", dir.path(), json!({"path": "link.txt"}), false).unwrap_err();
    assert!(error.contains("链接"), "{error}");
}

#[test]
fn read_file_legacy_compatibility_and_validation() {
    let dir = tempfile::tempdir().unwrap();
    write_text(dir.path(), "hello.txt", "three two two");
    let legacy = run_tool("read_file", dir.path(), json!({"path": "hello.txt"}), false).unwrap();
    assert_eq!(legacy, json!("three two two"));

    // 小多行文件无新参数仍返回原文本
    let small = "line1\nline2\nline3\n";
    write_text(dir.path(), "small.txt", small);
    let legacy_multi = run_tool("read_file", dir.path(), json!({"path": "small.txt"}), false).unwrap();
    assert_eq!(legacy_multi, json!(small));

    write_text(dir.path(), "lines.txt", "l1\nl2\nl3\nl4\n");
    let page = run_tool(
        "read_file",
        dir.path(),
        json!({"path": "lines.txt", "start_line": 2, "end_line": 3}),
        false,
    )
    .unwrap();
    assert_eq!(page["text"], "l2\nl3");
    assert_eq!(page["start_line"], 2);
    assert_eq!(page["end_line"], 3);
    assert!(page["next_line"].is_null());
    assert_eq!(page["truncated"], false);
    assert!(!page["version"].as_str().unwrap().is_empty());
    assert!(page["cursor"].is_null());

    let numbered = run_tool(
        "read_file",
        dir.path(),
        json!({"path": "lines.txt", "start_line": 2, "end_line": 3, "include_line_numbers": true}),
        false,
    )
    .unwrap();
    assert_eq!(numbered["text"], "2: l2\n3: l3");

    // 显式传入新参数（即使为默认值）返回分页对象
    let explicit = run_tool(
        "read_file",
        dir.path(),
        json!({"path": "lines.txt", "include_line_numbers": false}),
        false,
    )
    .unwrap();
    assert_eq!(explicit["text"], "l1\nl2\nl3\nl4");
    assert_eq!(explicit["start_line"], 1);
    assert_eq!(explicit["end_line"], 4);
    assert_eq!(explicit["truncated"], false);

    for args in [
        json!({"path": "lines.txt", "start_line": 0}),
        json!({"path": "lines.txt", "end_line": 0}),
        json!({"path": "lines.txt", "start_line": 3, "end_line": 2}),
        json!({"path": "lines.txt", "start_line": "2"}),
        json!({"path": "lines.txt", "cursor": "00", "start_line": 1}),
        json!({"path": "lines.txt", "cursor": ""}),
        json!({"path": "lines.txt", "unknown": true}),
    ] {
        assert!(run_tool("read_file", dir.path(), args, false).is_err());
    }

    write_bytes(dir.path(), "bin.dat", &[0x41, 0x00, 0x42]);
    let binary = run_tool("read_file", dir.path(), json!({"path": "bin.dat"}), false).unwrap_err();
    assert!(binary.contains("二进制"), "{binary}");

    write_bytes(dir.path(), "bad.txt", &[0xc3, 0x28]);
    let invalid = run_tool("read_file", dir.path(), json!({"path": "bad.txt"}), false).unwrap_err();
    assert!(invalid.contains("UTF-8"), "{invalid}");

    fs::create_dir(dir.path().join("sub")).unwrap();
    let directory = run_tool("read_file", dir.path(), json!({"path": "sub"}), false).unwrap_err();
    assert!(directory.contains("普通文件"), "{directory}");
}

#[test]
fn read_file_long_chinese_line_cursor_and_change_rejection() {
    let dir = tempfile::tempdir().unwrap();
    let long_line = "中".repeat(6000); // 18,000 字节
    let content = format!("{long_line}\n第二行");
    write_text(dir.path(), "cn.txt", &content);

    let first = run_tool("read_file", dir.path(), json!({"path": "cn.txt"}), false).unwrap();
    assert_eq!(first["truncated"], true);
    assert_eq!(first["start_line"], 1);
    assert_eq!(first["end_line"], 1);
    assert_eq!(first["next_line"], 1);
    let first_text = first["text"].as_str().unwrap();
    assert!(!first_text.is_empty());
    assert!(first_text.len() <= 16_000);
    assert!(first_text.chars().all(|ch| ch == '中'));
    let cursor = first["cursor"].as_str().unwrap().to_owned();
    assert_eq!(first["next_cursor"], first["cursor"]);

    // 游标与显式行范围互斥
    for args in [
        json!({"path": "cn.txt", "cursor": cursor, "start_line": 1}),
        json!({"path": "cn.txt", "cursor": cursor, "end_line": 2}),
    ] {
        let error = run_tool("read_file", dir.path(), args, false).unwrap_err();
        assert!(error.contains("游标与显式行范围"), "{error}");
    }

    let mut combined = first_text.to_owned();
    let mut next = Some(cursor.clone());
    let mut guard = 0;
    while let Some(token) = next.take() {
        guard += 1;
        assert!(guard < 10, "续读未终止");
        let page = run_tool(
            "read_file",
            dir.path(),
            json!({"path": "cn.txt", "cursor": token}),
            false,
        )
        .unwrap();
        let text = page["text"].as_str().unwrap();
        assert!(!text.contains('\u{FFFD}'));
        assert!(text.len() <= 16_000);
        combined.push_str(text);
        next = page["cursor"].as_str().map(str::to_owned);
        if next.is_none() {
            assert_eq!(page["truncated"], false);
            assert_eq!(page["start_line"], 1);
            assert_eq!(page["end_line"], 2);
            assert!(page["next_line"].is_null());
        } else {
            assert_eq!(page["end_line"], 1);
            assert_eq!(page["next_line"], 1);
        }
    }
    assert_eq!(combined, content);

    // 文件变更后拒绝续读
    let fresh = run_tool("read_file", dir.path(), json!({"path": "cn.txt"}), false).unwrap();
    let stale_cursor = fresh["cursor"].as_str().unwrap().to_owned();
    write_text(dir.path(), "cn.txt", &format!("{long_line}tail\n第二行"));
    let changed = run_tool(
        "read_file",
        dir.path(),
        json!({"path": "cn.txt", "cursor": stale_cursor}),
        false,
    )
    .unwrap_err();
    assert!(changed.contains("变更") || changed.contains("重新读取"), "{changed}");

    // 游标绑定文件
    let fresh = run_tool("read_file", dir.path(), json!({"path": "cn.txt"}), false).unwrap();
    let cursor = fresh["cursor"].as_str().unwrap().to_owned();
    write_text(dir.path(), "other.txt", &format!("{long_line}\n第二行"));
    let wrong = run_tool(
        "read_file",
        dir.path(),
        json!({"path": "other.txt", "cursor": cursor}),
        false,
    )
    .unwrap_err();
    assert!(wrong.contains("不匹配") || wrong.contains("变更"), "{wrong}");
}

#[test]
fn read_file_large_multiline_pagination_has_no_gaps() {
    let dir = tempfile::tempdir().unwrap();
    let lines: Vec<String> = (0..600)
        .map(|index| format!("line-{index:04}-{}", "x".repeat(40)))
        .collect();
    let content = lines.join("\n");
    assert!(content.len() > 16_000);
    write_text(dir.path(), "big.txt", &content);

    let first = run_tool("read_file", dir.path(), json!({"path": "big.txt"}), false).unwrap();
    assert_eq!(first["truncated"], true);
    assert!(first["cursor"].is_null());
    assert_eq!(first["start_line"], 1);
    let end = first["end_line"].as_u64().unwrap();
    assert!(end >= 1);
    assert_eq!(first["next_line"].as_u64().unwrap(), end + 1);
    assert!(first["text"].as_str().unwrap().len() <= 16_000);

    let mut collected = first["text"].as_str().unwrap().to_owned();
    let mut next_line = first["next_line"].as_u64();
    while let Some(start) = next_line {
        let page = run_tool(
            "read_file",
            dir.path(),
            json!({"path": "big.txt", "start_line": start}),
            false,
        )
        .unwrap();
        assert!(page["text"].as_str().unwrap().len() <= 16_000);
        assert_eq!(page["start_line"].as_u64().unwrap(), start);
        if !page["truncated"].as_bool().unwrap() {
            assert!(page["next_line"].is_null());
        } else {
            assert_eq!(
                page["next_line"].as_u64().unwrap(),
                page["end_line"].as_u64().unwrap() + 1
            );
        }
        collected.push('\n');
        collected.push_str(page["text"].as_str().unwrap());
        next_line = page["next_line"].as_u64();
    }
    assert_eq!(collected, content);
}

#[test]
fn list_directory_sorting_metadata_and_filters() {
    let dir = tempfile::tempdir().unwrap();
    for (rel, content) in [
        ("a.txt", "aaaaa"),
        ("b.txt", "b"),
        ("dir1/c.txt", "c"),
        ("dir1/sub/e.txt", "e"),
        ("dir2/f.txt", "f"),
        (".hidden", "h"),
        (".env", "secret"),
    ] {
        write_text(dir.path(), rel, content);
    }

    let default = run_tool("list_directory", dir.path(), json!({"path": "."}), false).unwrap();
    let paths = entry_paths(&default);
    assert_eq!(paths, vec![".hidden", "a.txt", "b.txt", "dir1", "dir2"]);
    assert_eq!(default["truncated"], false);
    assert!(default["next_cursor"].is_null());
    assert_eq!(default["skipped"], 1);
    assert_eq!(default["skipped_reasons"]["sensitive"], 1);
    let entries = default["entries"].as_array().unwrap();
    let a = entries
        .iter()
        .find(|entry| entry["path"] == "a.txt")
        .unwrap();
    assert_eq!(a["directory"], false);
    assert!(a.get("kind").is_none());

    let meta = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": ".", "include_metadata": true}),
        false,
    )
    .unwrap();
    let entries = meta["entries"].as_array().unwrap();
    let a = entries
        .iter()
        .find(|entry| entry["path"] == "a.txt")
        .unwrap();
    assert_eq!(a["kind"], "file");
    assert_eq!(a["bytes"], 5);
    assert!(a["modified"].is_u64());
    let dir1 = entries
        .iter()
        .find(|entry| entry["path"] == "dir1")
        .unwrap();
    assert_eq!(dir1["kind"], "directory");
    assert_eq!(dir1["directory"], true);

    let filtered = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": ".", "include_hidden": false}),
        false,
    )
    .unwrap();
    let paths = entry_paths(&filtered);
    assert_eq!(paths, vec!["a.txt", "b.txt", "dir1", "dir2"]);
    assert_eq!(filtered["skipped"], 1);

    let depth2 = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": ".", "recursive": true, "max_depth": 2}),
        false,
    )
    .unwrap();
    let paths = entry_paths(&depth2);
    assert!(paths.contains(&"dir1/c.txt".to_owned()));
    assert!(paths.contains(&"dir1/sub".to_owned()));
    assert!(paths.contains(&"dir2/f.txt".to_owned()));
    assert!(!paths.contains(&"dir1/sub/e.txt".to_owned()));
    assert_eq!(paths, {
        let mut sorted = paths.clone();
        sorted.sort();
        sorted
    });

    let depth3 = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": ".", "recursive": true, "max_depth": 3}),
        false,
    )
    .unwrap();
    assert!(entry_paths(&depth3).contains(&"dir1/sub/e.txt".to_owned()));

    for args in [
        json!({"path": ".", "recursive": false, "max_depth": 2}),
        json!({"path": ".", "max_depth": 0}),
        json!({"path": ".", "recursive": true, "max_depth": 6}),
        json!({"path": ".", "limit": 0}),
        json!({"path": ".", "limit": 201}),
        json!({"path": ".", "recursive": "yes"}),
        json!({"path": ".", "include_metadata": "yes"}),
    ] {
        assert!(run_tool("list_directory", dir.path(), args, false).is_err());
    }
}

#[test]
fn list_directory_pagination_cursor_invalidation_and_no_stuck_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let many = dir.path().join("many");
    fs::create_dir(&many).unwrap();
    for index in 0..25 {
        fs::write(many.join(format!("f{index:02}.txt")), "x").unwrap();
    }
    let expected: Vec<String> = (0..25).map(|index| format!("f{index:02}.txt")).collect();

    let mut collected = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let args = match cursor.as_ref() {
            Some(token) => json!({"path": "many", "limit": 10, "cursor": token}),
            None => json!({"path": "many", "limit": 10}),
        };
        let page = run_tool("list_directory", dir.path(), args, false).unwrap();
        let paths = entry_paths(&page);
        assert!(!paths.is_empty(), "签发了无法前进的游标");
        collected.extend(paths);
        cursor = page["next_cursor"].as_str().map(str::to_owned);
        match cursor.as_ref() {
            Some(_) => assert_eq!(page["truncated"], true),
            None => assert_eq!(page["truncated"], false),
        }
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(collected, expected);

    // 恰好消费完时不签发游标
    let exact = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "limit": 25}),
        false,
    )
    .unwrap();
    assert!(exact["next_cursor"].is_null());
    assert_eq!(exact["truncated"], false);

    // 单条目目录：limit=1 不签发游标
    write_text(dir.path(), "one/only.txt", "x");
    let single = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "one", "limit": 1}),
        false,
    )
    .unwrap();
    assert!(single["next_cursor"].is_null());
    assert_eq!(single["truncated"], false);
    assert_eq!(entry_paths(&single), vec!["only.txt"]);

    // 目录变化使游标失效
    let first = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "limit": 10}),
        false,
    )
    .unwrap();
    let token = first["next_cursor"].as_str().unwrap().to_owned();
    fs::write(many.join("zz_new.txt"), "x").unwrap();
    let changed = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "limit": 10, "cursor": token}),
        false,
    )
    .unwrap_err();
    assert!(changed.contains("变化") || changed.contains("重新列举"), "{changed}");
    fs::remove_file(many.join("zz_new.txt")).unwrap();

    // 过滤条件或不匹配目录使游标失效
    let first = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "limit": 10}),
        false,
    )
    .unwrap();
    let token = first["next_cursor"].as_str().unwrap().to_owned();
    let filter_mismatch = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "limit": 10, "include_hidden": false, "cursor": token}),
        false,
    )
    .unwrap_err();
    assert!(filter_mismatch.contains("过滤条件"), "{filter_mismatch}");
    let dir_mismatch = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "one", "limit": 10, "cursor": token}),
        false,
    )
    .unwrap_err();
    assert!(dir_mismatch.contains("目录不匹配") || dir_mismatch.contains("重新列举"), "{dir_mismatch}");

    // 篡改或非法游标
    let invalid = run_tool(
        "list_directory",
        dir.path(),
        json!({"path": "many", "cursor": "zz"}),
        false,
    )
    .unwrap_err();
    assert!(invalid.contains("游标"), "{invalid}");
}

#[test]
#[allow(unused_assignments)]
fn list_directory_traversal_limit_has_reason_and_no_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let many = dir.path().join("huge");
    fs::create_dir(&many).unwrap();
    for index in 0..3003 {
        fs::File::create(many.join(format!("f{index:04}.txt"))).unwrap();
    }
    let mut cursor: Option<String> = None;
    let mut seen = std::collections::BTreeSet::new();
    let mut last_truncated_reason = Value::Null;
    let mut last_cursor = Value::Null;
    let mut last_truncated = false;
    loop {
        let args = match cursor.as_ref() {
            Some(token) => json!({"path": "huge", "limit": 200, "cursor": token}),
            None => json!({"path": "huge", "limit": 200}),
        };
        let page = run_tool("list_directory", dir.path(), args, false).unwrap();
        let paths = entry_paths(&page);
        assert!(!paths.is_empty(), "游标无法前进");
        for path in paths {
            assert!(seen.insert(path), "分页出现重复条目");
        }
        last_cursor = page["next_cursor"].clone();
        last_truncated_reason = page["truncated_reason"].clone();
        last_truncated = page["truncated"].as_bool().unwrap();
        cursor = page["next_cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), 3000);
    assert_eq!(last_truncated, true);
    assert_eq!(last_cursor, Value::Null);
    assert_eq!(last_truncated_reason, "traversal_limit");
}

#[test]
fn search_files_substring_glob_exclude_and_limits() {
    let dir = tempfile::tempdir().unwrap();
    for rel in [
        "Alpha.txt",
        "alpha.txt",
        "notes.md",
        "root.rs",
        "src/main.rs",
        "src/lib.rs",
        "src/nested/deep.rs",
        "target/ignore.rs",
        "target/sub/out.rs",
        ".env",
    ] {
        write_text(dir.path(), rel, "x");
    }

    let exact = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "Alpha"}),
        false,
    )
    .unwrap();
    assert_eq!(entry_paths(&exact), vec!["Alpha.txt"]);

    // Windows 文件系统不区分大小写，无法同时存在同名不同大小写文件；用大小写差异验证匹配选项
    let case_sensitive = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "alpha"}),
        false,
    )
    .unwrap();
    assert!(entry_paths(&case_sensitive).is_empty());

    let case_insensitive = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "alpha", "case_sensitive": false}),
        false,
    )
    .unwrap();
    assert_eq!(entry_paths(&case_insensitive), vec!["Alpha.txt"]);

    let glob = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "**/*.rs", "match_mode": "glob", "exclude": ["**/target/**"]}),
        false,
    )
    .unwrap();
    let mut paths = entry_paths(&glob);
    paths.sort();
    assert_eq!(
        paths,
        vec!["root.rs", "src/lib.rs", "src/main.rs", "src/nested/deep.rs"]
    );

    let shallow = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "src/*.rs", "match_mode": "glob"}),
        false,
    )
    .unwrap();
    let mut paths = entry_paths(&shallow);
    paths.sort();
    assert_eq!(paths, vec!["src/lib.rs", "src/main.rs"]);

    let excluded_file = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "**/*.rs", "match_mode": "glob", "exclude": ["**/lib.rs", "**/target/**"]}),
        false,
    )
    .unwrap();
    let paths = entry_paths(&excluded_file);
    assert!(!paths.contains(&"src/lib.rs".to_owned()));

    // 无效模式与无效 Glob 明确报错，不回落为子串搜索
    let bad_mode = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "Alpha", "match_mode": "fuzzy"}),
        false,
    )
    .unwrap_err();
    assert!(bad_mode.contains("未知匹配模式"), "{bad_mode}");
    let bad_glob = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "[", "match_mode": "glob"}),
        false,
    )
    .unwrap_err();
    assert!(bad_glob.contains("Glob") || bad_glob.contains("模式"), "{bad_glob}");
    let bad_exclude = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "Alpha", "exclude": ["["]}),
        false,
    )
    .unwrap_err();
    assert!(bad_exclude.contains("排除") || bad_exclude.contains("模式"), "{bad_exclude}");

    // 命中上限与跳过原因统计
    for index in 0..5 {
        write_text(dir.path(), &format!("hits/h{index}.log"), "x");
    }
    let limited = run_tool(
        "search_files",
        dir.path(),
        json!({"path": "hits", "query": "h", "max_results": 2}),
        false,
    )
    .unwrap();
    assert_eq!(limited["entries"].as_array().unwrap().len(), 2);
    assert_eq!(limited["truncated"], true);
    assert_eq!(limited["truncated_reason"], "max_results");

    let skipped = run_tool(
        "search_files",
        dir.path(),
        json!({"path": ".", "query": "does-not-exist"}),
        false,
    )
    .unwrap();
    assert!(skipped["skipped"].as_u64().unwrap() >= 1);
    assert_eq!(skipped["skipped_reasons"]["sensitive"], 1);
    let reasons = skipped["skipped_reasons"].as_object().unwrap();
    let sum: u64 = reasons.values().map(|value| value.as_u64().unwrap()).sum();
    assert_eq!(skipped["skipped"].as_u64().unwrap(), sum);

    // 根目录不是目录或不存在直接报错
    let not_dir = run_tool(
        "search_files",
        dir.path(),
        json!({"path": "Alpha.txt", "query": "a"}),
        false,
    )
    .unwrap_err();
    assert!(not_dir.contains("不是目录"), "{not_dir}");
    let missing = run_tool(
        "search_files",
        dir.path(),
        json!({"path": "missing-dir", "query": "a"}),
        false,
    )
    .unwrap_err();
    assert!(missing.contains("不存在"), "{missing}");
}

#[test]
fn search_content_literal_regex_context_filters_and_skip_counts() {
    let dir = tempfile::tempdir().unwrap();
    write_text(
        dir.path(),
        "a.txt",
        "alpha\nBeta\nfn run() {\ngamma\nfn run_two() {\nomega\n",
    );
    write_text(dir.path(), "b.rs", "nothing\nfn run here\n");
    write_text(dir.path(), "SKIP.txt", "fn run should skip\n");
    write_text(dir.path(), "excluded/out.txt", "fn run out\n");
    write_bytes(dir.path(), "bin.dat", &[0x66, 0x00, 0x6e]);
    write_bytes(dir.path(), "bad.txt", &[0xff, 0xfe, 0x61]);
    write_text(dir.path(), "big.txt", &format!("{}\nfn run\n", "x".repeat(70_000)));
    write_text(dir.path(), ".env", "fn run secret\n");
    write_text(
        dir.path(),
        "ctx.txt",
        &(1..=10)
            .map(|line| {
                if line == 3 || line == 5 {
                    format!("needle-{line}")
                } else {
                    format!("plain-{line}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
    );

    let literal = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "fn run",
            "exclude": ["**/SKIP.txt", "excluded/**"]
        }),
        false,
    )
    .unwrap();
    let matches: Vec<(String, u64, bool)> = literal["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["path"].as_str().unwrap().to_owned(),
                entry["line"].as_u64().unwrap(),
                entry["match"].as_bool().unwrap(),
            )
        })
        .collect();
    assert!(matches.contains(&("a.txt".to_owned(), 3, true)));
    assert!(matches.contains(&("a.txt".to_owned(), 5, true)));
    assert!(matches.contains(&("b.rs".to_owned(), 2, true)));
    assert!(!matches.iter().any(|(path, _, _)| path == "SKIP.txt"));
    assert!(!matches.iter().any(|(path, _, _)| path == "excluded/out.txt"));
    let line3 = literal["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["path"] == "a.txt" && entry["line"] == 3)
        .unwrap();
    assert_eq!(line3["text"], "fn run() {");

    let insensitive = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "FN RUN",
            "case_sensitive": false,
            "include": ["a.txt"]
        }),
        false,
    )
    .unwrap();
    assert_eq!(insensitive["entries"].as_array().unwrap().len(), 2);

    let regex = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "fn\\s+run\\w*",
            "regex": true,
            "include": ["a.txt"]
        }),
        false,
    )
    .unwrap();
    let lines: Vec<u64> = regex["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["line"].as_u64().unwrap())
        .collect();
    assert_eq!(lines, vec![3, 5]);

    for query in ["(", "(?=run)", "(run)\\1"] {
        let error = run_tool(
            "search_content",
            dir.path(),
            json!({"path": ".", "query": query, "regex": true}),
            false,
        )
        .unwrap_err();
        assert!(error.contains("正则"), "{query}: {error}");
    }

    let included = run_tool(
        "search_content",
        dir.path(),
        json!({"path": ".", "query": "fn run", "include": ["**/*.rs"], "exclude": ["**/SKIP.txt"]}),
        false,
    )
    .unwrap();
    let paths: Vec<String> = entry_paths(&included);
    assert!(!paths.is_empty());
    assert!(paths.iter().all(|path| path == "b.rs"));

    // 排除优先于包含
    let excluded_wins = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "fn run",
            "include": ["**/*.txt"],
            "exclude": ["**/a.txt", "**/SKIP.txt", "excluded/**"]
        }),
        false,
    )
    .unwrap();
    assert!(!entry_paths(&excluded_wins).contains(&"a.txt".to_owned()));

    // 上下文：同一行不重复，上下文不计入 max_results 命中数
    let context = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "needle",
            "context_lines": 1,
            "include": ["ctx.txt"]
        }),
        false,
    )
    .unwrap();
    let entries = context["entries"].as_array().unwrap();
    let lines: Vec<u64> = entries
        .iter()
        .map(|entry| entry["line"].as_u64().unwrap())
        .collect();
    assert_eq!(lines, vec![2, 3, 4, 5, 6]);
    let matched_lines: Vec<u64> = entries
        .iter()
        .filter(|entry| entry["match"] == true)
        .map(|entry| entry["line"].as_u64().unwrap())
        .collect();
    assert_eq!(matched_lines, vec![3, 5]);

    let context_limited = run_tool(
        "search_content",
        dir.path(),
        json!({
            "path": ".",
            "query": "needle",
            "context_lines": 2,
            "max_results": 1,
            "include": ["ctx.txt"]
        }),
        false,
    )
    .unwrap();
    let entries = context_limited["entries"].as_array().unwrap();
    assert_eq!(
        entries
            .iter()
            .filter(|entry| entry["match"] == true)
            .count(),
        1
    );
    assert!(entries.len() > 1);
    assert_eq!(context_limited["truncated"], true);
    assert_eq!(context_limited["truncated_reason"], "max_results");
    let lines: Vec<u64> = entries
        .iter()
        .map(|entry| entry["line"].as_u64().unwrap())
        .collect();
    let mut unique = lines.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(lines.len(), unique.len());
    for entry in entries {
        if entry["line"] == 3 {
            assert_eq!(entry["match"], true);
        } else {
            assert_eq!(entry["match"], false);
        }
    }

    for args in [
        json!({"path": ".", "query": "a", "context_lines": 6}),
        json!({"path": ".", "query": "a", "context_lines": -1}),
        json!({"path": ".", "query": "a", "max_results": 0}),
        json!({"path": ".", "query": "a", "include": ["["]}),
        json!({"path": ".", "query": "a", "unknown": 1}),
    ] {
        assert!(run_tool("search_content", dir.path(), args, false).is_err());
    }

    // 按原因统计跳过数
    let skipped = run_tool(
        "search_content",
        dir.path(),
        json!({"path": ".", "query": "zzz-no-match-zzz"}),
        false,
    )
    .unwrap();
    assert_eq!(skipped["entries"].as_array().unwrap().len(), 0);
    let reasons = skipped["skipped_reasons"].as_object().unwrap();
    assert_eq!(reasons["binary"], 1);
    assert_eq!(reasons["invalid_utf8"], 1);
    assert_eq!(reasons["too_large"], 1);
    assert_eq!(reasons["sensitive"], 1);
    let sum: u64 = reasons.values().map(|value| value.as_u64().unwrap()).sum();
    assert_eq!(skipped["skipped"].as_u64().unwrap(), sum);

    let not_dir = run_tool(
        "search_content",
        dir.path(),
        json!({"path": "a.txt", "query": "fn"}),
        false,
    )
    .unwrap_err();
    assert!(not_dir.contains("不是目录"), "{not_dir}");
}

#[test]
fn paths_guard_rejects_dangerous_inputs_and_tracks_identity() {
    let dir = tempfile::tempdir().unwrap();
    write_text(dir.path(), "sub/a.txt", "one");

    for raw in [
        r"\\.\C:\Windows",
        r"\\server\share",
        "sub/a.txt:stream",
        "../outside",
        "sub/../sub/a.txt",
        "CON",
        "sub/a.txt.",
    ] {
        assert!(
            paths::resolve(dir.path(), raw, false, false).is_err(),
            "应拒绝 {raw}"
        );
    }
    let absolute = normalize(&dir.path().join("sub/a.txt").canonicalize().unwrap());
    assert!(paths::resolve(dir.path(), &absolute, false, false).is_err());

    // 新路径从最近已存在父目录验证
    let created = paths::resolve(dir.path(), "sub/new/deeper/file.txt", false, true).unwrap();
    assert!(created.ends_with("file.txt"));
    assert!(created.starts_with(&dir.path().canonicalize().unwrap()));
    assert!(paths::resolve(dir.path(), "sub/new/deeper/file.txt", false, false).is_err());

    // 完全访问可解析工作区外普通路径，但系统保护路径仍被拒绝
    let outside = tempfile::tempdir().unwrap();
    write_text(outside.path(), "ok.txt", "x");
    let outside_file = outside.path().join("ok.txt").canonicalize().unwrap();
    assert!(paths::resolve(dir.path(), &normalize(&outside_file), true, false).is_ok());
    assert!(paths::check_target(dir.path(), &outside_file, true).is_ok());
    #[cfg(windows)]
    {
        assert!(paths::system_protected(Path::new(r"C:\Windows\System32")));
        assert!(paths::system_protected(Path::new(r"C:\")));
        let error = paths::check_target(dir.path(), Path::new(r"C:\Windows"), true).unwrap_err();
        assert!(error.contains("系统保护"), "{error}");
    }

    // 父目录身份与目标版本复核
    let parent = dir.path().join("pdir");
    fs::create_dir(&parent).unwrap();
    let target = parent.join("x.txt");
    fs::write(&target, "v1").unwrap();
    let guard = paths::PathGuard::capture(target.clone()).unwrap();
    guard.verify_before_commit().unwrap();
    fs::write(&target, "version-2").unwrap();
    assert!(guard.verify_before_commit().is_err());
    let guard = paths::PathGuard::capture(target.clone()).unwrap();
    let moved = dir.path().join("pdir_old");
    fs::rename(&parent, &moved).unwrap();
    fs::create_dir(&parent).unwrap();
    let error = guard.verify_parent().unwrap_err();
    assert!(error.contains("父目录"), "{error}");

    // 多路径加锁可重复持有
    let lock_a = dir.path().join("lock-a");
    let lock_b = dir.path().join("lock-b");
    let _guards = paths::PathLocks::acquire([lock_b.as_path(), lock_a.as_path(), lock_b.as_path()])
        .unwrap();
    drop(_guards);
    let path_clone = lock_a.clone();
    let handle = std::thread::spawn(move || {
        let _guard = paths::PathLocks::acquire([path_clone.as_path()]).unwrap();
    });
    handle.join().unwrap();
}
