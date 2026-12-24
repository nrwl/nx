//! Parallel run-commands output and readyWhen

use super::*;

#[test]
fn parallel_commands_join_their_output_in_the_order_they_finish() {
    let (_, result) = run_one("par-ok");
    assert_eq!(result["status"], "success");
    assert_eq!(
        output_of(&result),
        "> echo two\r\n\r\ntwo\n\r\n> sleep 0.3; echo one\r\n\r\none\n"
    );
}

#[test]
fn ready_when_text_read_after_a_failed_exit_completes_the_task() {
    let (_, result) = run_one("par-ready-after-exit");
    assert_eq!(result["code"], 0, "{result}");
}

#[test]
fn a_failed_command_read_after_a_sibling_is_ready_ends_the_task_as_it_ends() {
    // Its own readyWhen text still completes the task
    for (id, code) in [
        ("par-tail-after-sibling-ready", 1),
        ("par-ready-after-sibling-ready", 0),
    ] {
        let (_, result) = run_one(id);
        assert_eq!(result["code"], code, "{id}: {result}");
    }
}

#[test]
fn the_first_parallel_command_to_fail_stops_the_rest() {
    let started = std::time::Instant::now();
    let (_, result) = run_one("par-fail");
    assert_eq!(result["status"], "failure");
    assert_eq!(result["code"], 1);
    let output = output_of(&result);
    assert!(
        output.starts_with("> echo bad; exit 2\r\n\r\nbad\n\r\n"),
        "{output:?}"
    );
    assert!(
        output.ends_with(r#"Warning: command "echo bad; exit 2" exited with non-zero status code"#),
        "{output:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn ready_when_ends_the_task_once_its_text_is_printed() {
    let (_, result) = run_one("par-ready");
    assert_eq!(result["status"], "success");
    // Without what the command prints later, as it keeps running
    assert_eq!(
        output_of(&result),
        "> echo starting; sleep 0.3; echo up; sleep 1; echo late\r\n\r\nstarting\nup\n"
    );
}

#[test]
fn dispose_kills_forks_but_not_what_a_ready_when_leaves_running() {
    use crate::native::tasks::orchestrator::kill_live_pids;
    let tasks = [("par-ready-stays", NONE)];
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &tasks,
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .unwrap()
            .unwrap();
        let live = &o.config.live_pids;
        let server: Vec<u32> = live.lock().unwrap().keys().copied().collect();
        assert!(!server.is_empty());
        let mut fork = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        live.lock().unwrap().insert(fork.id(), true);
        // As `dispose` does
        kill_live_pids(live, true);
        assert!(fork.wait().is_ok_and(|status| !status.success()));
        // Its watcher would have reaped it by now
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            server
                .iter()
                .all(|pid| live.lock().unwrap().contains_key(pid))
        );
        kill_live_pids(live, false);
    });
}

#[test]
fn ready_when_counts_strings_any_command_prints() {
    let (_, result) = run_one("par-ready-split");
    assert_eq!(result["status"], "success");
    // The command that printed the last string ends the task, with its output
    assert_eq!(
        output_of(&result),
        "> sleep 0.3; echo web-up; sleep 1; echo late\r\n\r\nweb-up\n"
    );
}

#[test]
fn commands_that_exit_before_ready_when_fail_the_task_with_the_strings_missing() {
    let (_, result) = run_one("par-early");
    assert_eq!(result["status"], "failure");
    assert_eq!(
        output_of(&result),
        concat!(
            "> echo a\r\n\r\na\n",
            r#"Warning: command "echo a" exited before printing the readyWhen text "never""#
        )
    );
}

#[test]
fn a_parallel_command_prefixes_its_lines_that_are_not_blank() {
    let (_, result) = run_one("par-styled");
    assert_eq!(result["status"], "success");
    assert!(
        output_of(&result).contains("api a\n\napi b\n"),
        "{:?}",
        output_of(&result)
    );
}

#[test]
fn a_parallel_command_colors_each_chunk_it_prints_and_nothing_else() {
    test_colors::on();
    let (_, result) = run_one("par-colored");
    let output = output_of(&result);
    assert!(output.contains("\x1b[32ma\n\x1b[0m"), "{output:?}");
    // Its end of output is not a chunk
    assert!(!output.contains("\x1b[32m\x1b[0m"), "{output:?}");
    assert!(!output.contains("\x1b[31m"), "{output:?}");
}

#[test]
fn prefixed_output_streams_each_line_after_the_project_to_stdout() {
    let (host, result) = run_one("prefixed");
    assert_eq!(result["status"], "success");
    let mut written = calls_of(&host, "writeTaskOutput");
    written.sort_by_key(|w| w["chunk"].as_str().unwrap().to_string());
    // The command `runTask` logs, and no header: run-commands streams
    // nothing itself
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run prefixed:t\n\n", "stderr": false }),
            json!({ "chunk": "prefixed: hi\n", "stderr": false }),
            json!({ "chunk": "prefixed: there\n", "stderr": false }),
        ]
    );
}

#[test]
fn the_ready_when_warning_is_prefixed_too() {
    let (host, _) = run_one("prefixed-early");
    let written: Vec<Value> = calls_of(&host, "writeTaskOutput");
    assert_eq!(
        written,
        [
            json!({ "chunk": "\n> nx run prefixed-early:t\n\n", "stderr": false }),
            json!({ "chunk": "prefixed-early: a\n", "stderr": false }),
            json!({
                "chunk": "prefixed-early: Warning: command \"echo a\" exited before printing the readyWhen text \"never\"\n",
                "stderr": false
            }),
        ]
    );
}

#[test]
fn what_the_tui_shows_of_a_task_reaches_its_summary() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    for pty in [false, true] {
        let shown = shown_in_summary("serial-ok", pty);
        assert!(
            shown.contains("one\n") && shown.contains("two\n"),
            "pty {pty}: {shown:?}"
        );
    }
}

fn shown_in_summary(id: &str, pty: bool) -> String {
    use crate::native::tui::lifecycle::{TuiCliArgs, TuiConfig};
    let summary =
        crate::native::tasks::orchestrator::output::tui_summary::SummaryStatuses::default();
    let marks = summary.clone();
    let tui = super::super::tui::create(
        super::super::tui::TuiOptions {
            project_names: vec![],
            cli_args: TuiCliArgs {
                targets: None,
                tui_auto_exit: None,
            },
            config: TuiConfig {
                auto_exit: None,
                suppress_hints: None,
            },
            cloud: false,
        },
        crate::native::tasks::types::TaskGraph {
            roots: vec![],
            tasks: Default::default(),
            dependencies: Default::default(),
            continuous_dependencies: Default::default(),
        },
        vec![],
        true,
        HashMap::new(),
        String::new(),
    );
    let (_, o) = orchestrator_with(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[(id, NONE)],
        1,
        false,
        |config, _| {
            config.pty_supported = pty;
            config.tui_enabled = true;
            config.tui = Some(tui.with_summary(Some(marks)));
        },
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
    });
    summary.output_of(id)
}

#[test]
fn a_command_settles_after_its_exit_and_what_it_leaves_still_prints() {
    let (host, o) = orchestrator_with(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("orphan", NONE)],
        1,
        false,
        |_, _| {},
    );
    let started = std::time::Instant::now();
    let settled = block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
        let settled = started.elapsed();
        let late = || {
            calls_of(&host, "writeTaskOutput")
                .iter()
                .any(|c| c["chunk"] == "late\n")
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            while !late() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("what the command left was never read");
        settled
    });
    assert!(settled < Duration::from_millis(1300), "{settled:?}");
    let result = &post_run_results(&host)["orphan"].0;
    assert_eq!(
        output_of(result),
        "> echo early; (sleep 1.3; echo late) &\r\n\r\nearly\n"
    );
}

#[test]
fn what_a_command_leaves_is_still_read_once_the_orchestrator_is_disposed() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("orphan", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
        // As `dispose` closes the jobs
        let (jobs, closed) = tokio::sync::mpsc::unbounded_channel();
        drop(jobs);
        crate::native::tasks::orchestrator::napi::serve_jobs(Rc::clone(&o), closed).await;
    });
    let late = calls_of(&host, "writeTaskOutput");
    assert!(late.iter().any(|c| c["chunk"] == "late\n"), "{late:#?}");
}

#[test]
fn a_ready_when_command_is_still_read_once_the_orchestrator_is_disposed() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("par-ready-writes", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 0).await.unwrap();
        let (jobs, closed) = tokio::sync::mpsc::unbounded_channel();
        drop(jobs);
        crate::native::tasks::orchestrator::napi::serve_jobs(Rc::clone(&o), closed).await;
    });
    let written = calls_of(&host, "writeTaskOutput");
    let later = written
        .iter()
        .any(|c| c["chunk"].as_str().is_some_and(|c| c.contains("later")));
    assert!(later, "{written:#?}");
}

#[test]
fn a_pty_child_left_running_at_dispose_is_forgotten_once_it_exits() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let (_, o) = orchestrator_with(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve-brief", NONE)],
        1,
        false,
        |config, _| config.pty_supported = true,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        assert!(!o.config.live_pids.lock().unwrap().is_empty());
        let (jobs, closed) = tokio::sync::mpsc::unbounded_channel();
        drop(jobs);
        crate::native::tasks::orchestrator::napi::serve_jobs(Rc::clone(&o), closed).await;
    });
    // Else the exit hook would kill its pid, which the pty already freed
    assert!(o.config.live_pids.lock().unwrap().is_empty());
}

#[test]
fn ready_when_text_a_command_leaves_after_its_exit_completes_the_task() {
    let (_, result) = run_one("par-ready-orphan");
    assert_eq!(result["code"], 0, "{result}");
}
