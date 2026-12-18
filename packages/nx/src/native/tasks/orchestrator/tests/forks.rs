//! Forked executors and their output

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
