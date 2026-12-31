//! Log checks: a server is ready once its output matches

use super::*;

#[test]
fn a_server_planned_here_is_ready_once_its_log_matches() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        SERVING,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
}

#[test]
fn a_server_planned_here_prints_its_command_before_a_hold_on_it() {
    let workspace = tempfile::tempdir().unwrap();
    // Fails soon, so the run ends
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["never printed"], "timeout": 300 }),
        SERVING,
    );
    // Streamed, so its command header is written
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.probed_producers = HashMap::from([("slowest".to_string(), vec![id])]);
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-streamed-here", NONE),
            ("slowest", &["~serve-streamed-here"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1))
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
            .unwrap();
        o.request_stop();
        o.cleanup().await.unwrap();
    });
    let calls = host.calls.borrow();
    let at = |found: &dyn Fn(&(String, Value)) -> bool| {
        calls
            .iter()
            .position(found)
            .unwrap_or_else(|| panic!("{calls:#?}"))
    };
    let header = at(&|(kind, payload)| {
        kind == "writeTaskOutput" && payload["chunk"].as_str().unwrap().contains("echo serving")
    });
    let is_hold = |(kind, payload): &(String, Value)| {
        kind == "log" && payload["message"] == "Waiting for \"serve-streamed-here\" to be ready..."
    };
    assert!(header < at(&is_hold), "{calls:#?}");
    // Logged once, however often dispatch holds it
    assert_eq!(calls.iter().filter(|c| is_hold(c)).count(), 1, "{calls:#?}");
}

#[test]
fn a_hold_is_logged_once_and_only_where_task_output_prints() {
    let logged = |configure| {
        let (host, o) = configured(configure);
        block_on(async {
            o.readiness.log_holds(&["serve".into()]).await.unwrap();
            o.readiness.log_holds(&["serve".into()]).await.unwrap();
        });
        calls_of(&host, "log")
    };
    assert_eq!(
        logged(|_| {}),
        [json!({ "message": "Waiting for \"serve\" to be ready...", "error": false })]
    );
    // The `summary` style
    assert_eq!(
        logged(|c| c.prints_task_output = false),
        Vec::<Value>::new()
    );
    assert_eq!(logged(|c| c.tui_enabled = true), Vec::<Value>::new());
}

#[test]
fn a_readiness_message_stays_off_stderr_under_the_tui() {
    let (host, o) = configured(|c| c.tui_enabled = true);
    block_on(o.readiness.print_message("serve", "Not ready.")).unwrap();
    assert_eq!(calls_of(&host, "log"), Vec::<Value>::new());
}

#[test]
fn a_log_check_here_reads_a_pty_as_its_output_comes() {
    let workspace = tempfile::tempdir().unwrap();
    let host = run_server_on_pty(planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        SERVING,
    ));
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_skips_the_header_a_pty_prints() {
    let workspace = tempfile::tempdir().unwrap();
    let host = run_server_on_pty(planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"], "timeout": 300 }),
        r#"{ "command": "echo started; sleep 30 # serving" }"#,
    ));
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 2 }))
    );
}

#[test]
fn a_log_check_here_reads_the_output_as_prefixed() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["web serving"] }),
        r#"{ "commands": [{ "command": "echo serving; sleep 30", "prefix": "web" }], "parallel": true }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_reads_stderr() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "echo serving >&2; sleep 30" }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness").last(),
        Some(&json!({ "taskId": "serve", "status": 1 }))
    );
}

#[test]
fn a_log_check_here_reads_the_warning_that_commands_exited_before_ready() {
    let workspace = tempfile::tempdir().unwrap();
    // As JS feeds the warning to its output callbacks
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["exited before printing"] }),
        r#"{ "commands": ["echo a", "echo b"], "parallel": true, "readyWhen": ["never"] }"#,
    );
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert!(
        calls_of(&host, "setTaskReadiness").contains(&json!({ "taskId": "serve", "status": 1 })),
        "{:#?}",
        host.log.borrow()
    );
}

#[test]
fn a_log_check_here_times_out_on_a_match_only_in_the_command_header() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"], "timeout": 300 }),
            r#"{ "command": "echo started; sleep 30 # serving" }"#,
        )
    };
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    let failure = ready_when::timeout_message("serve", 300, "logMatches \"serving\"");
    assert_eq!(errors_logged(&host), [failure.as_str()]);
    // Kept with its output
    let output = kept(&host, "serve").unwrap();
    assert!(output.ends_with(&format!("\n{failure}\n")), "{output:?}");
    let cache = host.cache.borrow().clone().unwrap();
    let recorded = cache.recorded.lock().unwrap().clone();
    assert!(
        recorded.contains(&("h-serve".to_string(), output.len() as u64)),
        "{recorded:?}"
    );
}
