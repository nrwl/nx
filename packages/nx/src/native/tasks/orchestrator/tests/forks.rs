//! Forked executors, legacy forks, and their output

use super::*;

#[test]
fn a_forked_executor_is_told_what_to_run_and_its_messages_go_to_the_parent() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork"].0;
    assert_eq!(
        (&result["status"], &result["code"]),
        (&json!("failure"), &json!(3))
    );
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains("out\r\n\n") && output.contains("err\n"),
        "{output:?}"
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    // Printed once it exits, as it streamed nothing
    assert!(calls_of(&host, "writeTaskOutput").is_empty());
    assert_eq!(exited(&host.post_runs.borrow()[0]), "fork");
}

#[test]
fn a_fork_on_a_pty_has_it_as_its_terminal_and_its_channel_on_fd3() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-pty"].0;
    assert_eq!(result["code"], 3);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("> nx run fork-pty:t") && output.contains("on-its-tty\r\n"),
        "{output:?}"
    );
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":1}"# })]
    );
    assert!(calls_of(&host, "exitProcess").is_empty());
}

#[test]
fn nx_exits_with_a_pty_fork_a_signal_ended() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty-interrupted", NONE)],
        1,
        false,
    );
    assert_eq!(calls_of(&host, "exitProcess"), [json!({ "code": 130 })]);
    // What it sent before it went still reaches the parent
    assert_eq!(
        calls_of(&host, "sendToParent"),
        [json!({ "message": r#"{"custom":2}"# })]
    );
}

#[test]
fn a_planned_task_in_an_invocation_loop_is_reported_once_it_has_started() {
    use crate::native::tasks::task_invocation_tracker::tests::{ROOT_PID, in_memory_db, tracker};
    let db = in_memory_db();
    // A parent nx process runs `b` already
    let parent = 7;
    tracker(&db, vec![ROOT_PID])
        .register_task(parent, "b".into(), String::new())
        .unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        tracker: RefCell::new(Some(tracker(&db, vec![ROOT_PID, parent]))),
        workspace: Some(workspace.path().into()),
        run_commands_options: HashMap::from([(
            "b".to_string(),
            r#"{ "overrides": {}, "options": { "command": "true" } }"#.to_string(),
        )]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    let log = host.log.borrow().clone();
    let [report] = errors_logged(&host).try_into().unwrap();
    let (title, body) = report.split_once("\n\n").unwrap();
    assert_eq!(title, "Recursive task invocation detected");
    assert!(body.contains("\n  b -> b\n"), "{body}");
    let reported = logged_at(&host, &report);
    assert!(position(&log, "startTasks b") < reported, "{log:#?}");
    assert!(reported < position(&log, "exitProcess "));
    assert_eq!(calls_of(&host, "exitProcess"), [json!({ "code": 1 })]);
}

#[test]
fn a_pty_fork_that_cannot_start_fails_with_why() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-pty-missing", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-pty-missing"].0;
    assert_eq!(result["code"], 1);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(output.contains("/nonexistent/node"), "{output:?}");
    assert!(calls_of(&host, "exitProcess").is_empty());
}

#[test]
fn a_fork_that_sends_what_is_not_json_says_so_in_its_output() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-garbled", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let output = results["fork-garbled"].0["terminalOutput"]
        .as_str()
        .unwrap();
    assert!(
        output.starts_with("Error: the executor sent a message that is not JSON"),
        "{output:?}"
    );
    assert!(calls_of(&host, "sendToParent").is_empty());
}

#[test]
fn a_fork_that_cannot_start_fails_its_task() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-missing", NONE)],
        1,
        false,
    );
    let results = post_run_results(&host);
    let result = &results["fork-missing"].0;
    assert_eq!(result["code"], 1);
    // The host prints it with the task's other output
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("Error: spawn /nonexistent/node"),
        "{output:?}"
    );
}

#[test]
fn a_fork_ends_without_reading_its_message_once_its_channel_and_pipes_close() {
    let started = std::time::Instant::now();
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-deaf", NONE), ("fork-lingering", NONE)],
        2,
        false,
    );
    let results = post_run_results(&host);
    assert_eq!(results["fork-deaf"].0["status"], "success");
    let lingering = &results["fork-lingering"].0;
    assert_eq!(lingering["status"], "success");
    // As JS's 'close', which waits on the grandchild that holds both 2s
    assert!(output_of(lingering).contains("late"), "{lingering}");
    assert!(started.elapsed() >= Duration::from_millis(1800));
}

#[test]
fn a_streamed_fork_writes_its_non_empty_lines_as_they_come() {
    let host = run_on(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("fork-streamed", NONE)],
        1,
        false,
    );
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run fork-streamed:t\n\n", "stderr": false }),
            json!({ "chunk": "err\n", "stderr": true }),
            json!({ "chunk": "out\n", "stderr": false }),
        ]
    );
    let results = post_run_results(&host);
    let output = results["fork-streamed"].0["terminalOutput"]
        .as_str()
        .unwrap();
    assert!(output.contains("out\r\n\n"), "{output:?}");
}

#[test]
fn a_prefixed_fork_writes_its_lines_prefixed_by_its_project() {
    let (host, _) = run_one("fork-prefixed");
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run fork-prefixed:t\n\n", "stderr": false }),
            json!({ "chunk": "fork-prefixed: err\n", "stderr": true }),
            json!({ "chunk": "fork-prefixed: out\n", "stderr": false }),
        ]
    );
}

#[test]
fn a_legacy_fork_with_pipes_runs_as_any_other_fork_does() {
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("fork", NONE)],
        1,
        false,
    );
    let result = &post_run_results(&host)["fork"].0;
    assert_eq!(result["code"], 3);
    let output = result["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains("out\r\n\n") && output.contains("err\n"),
        "{output:?}"
    );
    assert_eq!(exited(&host.post_runs.borrow()[0]), "fork");
    // Only the legacy runner gives a fork a file to write
    let dir = tempfile::tempdir().unwrap();
    let tasks = [("fork-direct", NONE)];
    let host = run_on(
        FakeHost::default(),
        cache_in(&dir),
        false,
        false,
        &tasks,
        1,
        false,
    );
    assert_eq!(exited(&host.post_runs.borrow()[0]), "fork-direct");
}

#[test]
fn a_legacy_fork_without_pipes_writes_its_own_output_which_nx_reads() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [
        ("fork-direct", NONE),
        ("fork-direct-streamed", NONE),
        ("fork-direct-ok", NONE),
    ];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 3, false);
    let results = post_run_results(&host);
    let quiet = "own stream= capture=true\n";
    let streamed = "own stream=true capture=true\n";
    assert_eq!(
        (
            &results["fork-direct"].0["code"],
            &results["fork-direct"].0["terminalOutput"]
        ),
        (&json!(3), &json!(quiet))
    );
    assert_eq!(
        results["fork-direct-streamed"].0["terminalOutput"],
        streamed
    );
    // Printed as it exits, as the host prints none of them
    let mut printed = calls_of(&host, "printTaskTerminalOutput");
    printed.sort_by_key(|p| p["taskId"].to_string());
    assert_eq!(
        printed,
        [
            json!({ "taskId": "fork-direct", "status": "failure", "terminalOutput": quiet }),
            json!({ "taskId": "fork-direct-ok", "status": "success", "terminalOutput": quiet }),
        ]
    );
    assert!(host.post_runs.borrow().iter().all(|p| exited(p).is_null()));
    assert_eq!(calls_of(&host, "sendToParent").len(), 3);
    let written = calls_of(&host, "writeTaskOutput");
    assert!(
        written
            .iter()
            .any(|w| w.to_string().contains("run fork-direct-streamed:t")),
        "{written:?}"
    );
    // It streamed to Nx's own stdout, not through Nx
    assert!(
        !written
            .iter()
            .any(|w| w.to_string().contains("direct-marker")),
        "{written:?}"
    );
}

#[test]
fn a_legacy_fork_names_its_output_file_as_the_cache_does() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("terminalOutputs")).unwrap();
    // A trailing slash, which `getTaskOutputsPath`'s join drops
    let cache = Arc::new(FakeCache {
        directory: Some(format!("{}/", dir.path().display())),
        ..Default::default()
    });
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let host = run_on(
        host,
        cache,
        false,
        false,
        &[("fork-direct", NONE)],
        1,
        false,
    );
    let result = &post_run_results(&host)["fork-direct"].0;
    assert_eq!(result["terminalOutput"], "own stream= capture=true\n");
}

#[test]
fn a_legacy_fork_that_cannot_start_prints_why() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [("fork-direct-missing", NONE)];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    let output = printed["terminalOutput"].as_str().unwrap();
    assert!(
        output.starts_with("Error: spawn /nonexistent/node"),
        "{output:?}"
    );
    assert_eq!(post_run_results(&host)["fork-direct-missing"].0["code"], 1);

    // Streamed, the error goes out as the task's output, and is not printed
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [("fork-direct-streamed-missing", NONE)];
    let dir = tempfile::tempdir().unwrap();
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
    let written = calls_of(&host, "writeTaskOutput");
    assert!(
        written
            .iter()
            .any(|w| w.to_string().contains("Error: spawn /nonexistent/node")),
        "{written:?}"
    );
}

#[test]
fn a_legacy_fork_whose_output_file_cannot_be_read_fails_as_js_has_it() {
    let dir = tempfile::tempdir().unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        ..Default::default()
    };
    let tasks = [
        ("fork-direct-unwritten", NONE),
        ("fork-direct-killed", NONE),
    ];
    let cache = cache_in(&dir);
    // Before the run, which leaves each failure at the path
    let errors: HashMap<&str, String> = tasks
        .iter()
        .map(|(id, _)| {
            let path = dir.path().join("terminalOutputs").join(format!("h-{id}"));
            let error = std::fs::read(&path).unwrap_err();
            (*id, format!("Cannot open {}: {error}", path.display()))
        })
        .collect();
    let host = run_on(host, cache, false, false, &tasks, 2, false);
    let results = post_run_results(&host);
    let mut logged = calls_of(&host, "log");
    logged.sort_by_key(|l| l.to_string());
    let mut expected = vec![];
    for (id, code, signal) in [
        ("fork-direct-killed", 143, "SIGTERM"),
        ("fork-direct-unwritten", 3, "null"),
    ] {
        let error = &errors[id];
        let (result, _) = &results[id];
        assert_eq!(
            (&result["code"], &result["terminalOutput"]),
            (&json!(1), &json!(error))
        );
        expected.push(json!({
            "message": format!(
                "Unable to print terminal output for Task \"{id}\".\nTask failed with Exit Code {code} and Signal \"{signal}\".\n\nReceived error message:\n{error}"
            ),
            "error": false,
        }));
    }
    assert_eq!(logged, expected);
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
}

#[test]
fn a_legacy_forked_server_checks_readiness_in_the_env_it_starts_with() {
    let dir = tempfile::tempdir().unwrap();
    let id = "serve-direct";
    let inputs = json!({
        "overrides": {}, "configuration": "", "options": {},
        "readyWhen": { "url": "{env.FORCE_COLOR}" }, "runCommands": false, "schema": 0,
        "projectRoot": "", "projectName": id, "relativeCwd": "",
    });
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let inputs = parse_inputs(&inputs.to_string(), &[Some(Arc::new(schema))]).unwrap();
    let host = FakeHost {
        process_env: legacy_runner(),
        fork_messages: HashMap::from([(id.into(), fork_message(id))]),
        fork_argv: fork_argv(&[id]),
        ready_when_inputs: HashMap::from([(id.into(), Arc::new(inputs))]),
        ..Default::default()
    };
    let tasks = [(id, NONE), ("slow", &["~serve-direct"][..])];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    // A fork that writes its own output gets no `FORCE_COLOR`
    let warning = unchecked_warning(
        "Task \"serve-direct\" has an invalid \"readyWhen\": \"{env.FORCE_COLOR}\" has no value.",
    );
    let errors = errors_logged(&host);
    assert!(errors.contains(&warning), "{errors:#?}");
}

#[test]
fn a_forked_server_is_ready_once_its_log_matches() {
    let dir = tempfile::tempdir().unwrap();
    let inputs = json!({
        "overrides": {}, "configuration": "", "options": {},
        "readyWhen": { "logMatches": ["out"] }, "runCommands": false, "schema": 0,
        "projectRoot": "", "projectName": "serve-fork", "relativeCwd": "",
    });
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let inputs = parse_inputs(&inputs.to_string(), &[Some(Arc::new(schema))]).unwrap();
    let host = FakeHost {
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        fork_messages: HashMap::from([("serve-fork".into(), fork_message("serve-fork"))]),
        fork_argv: fork_argv(&["serve-fork"]),
        ready_when_inputs: HashMap::from([("serve-fork".into(), Arc::new(inputs))]),
        ..Default::default()
    };
    let tasks = [("serve-fork", NONE), ("slow", &["~serve-fork"][..])];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 1, false);
    let readiness = calls_of(&host, "setTaskReadiness");
    assert!(
        readiness.contains(&json!({ "taskId": "serve-fork", "status": 1 })),
        "{readiness:#?}"
    );
}

#[test]
fn a_legacy_forked_server_starts_here_and_hands_on_the_output_it_wrote() {
    let dir = tempfile::tempdir().unwrap();
    let servers = ["serve-direct", "serve-direct-unwritten"];
    let host = FakeHost {
        process_env: legacy_runner(),
        fork_messages: servers.map(|id| (id.into(), fork_message(id))).into(),
        fork_argv: fork_argv(&servers),
        ..Default::default()
    };
    let tasks = [
        (servers[0], NONE),
        (servers[1], NONE),
        ("slow", &["~serve-direct", "~serve-direct-unwritten"][..]),
    ];
    let host = run_on(host, cache_in(&dir), false, false, &tasks, 2, false);
    // Each fork wrote its own file, or none
    let quiet = "own stream= capture=true\n";
    assert_eq!(kept(&host, servers[0]).as_deref(), Some(quiet));
    assert_eq!(kept(&host, servers[1]), None);
    assert_eq!(
        calls_of(&host, "printTaskTerminalOutput"),
        [json!({ "taskId": servers[0], "status": "failure", "terminalOutput": quiet })]
    );
    let unable = calls_of(&host, "log");
    assert!(
        unable.iter().any(|l| l["message"]
            .as_str()
            .unwrap()
            .starts_with("Unable to print terminal output for Task \"serve-direct-unwritten\".\nTask failed with Exit Code 3 and Signal \"null\".")),
        "{unable:?}"
    );
}
