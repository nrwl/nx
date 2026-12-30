//! The JS handle to a server this process runs: its output, kill and exit

use super::*;

#[test]
fn a_handle_reads_a_server_s_output_from_its_start_until_it_exits() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["last"] }),
        r#"{ "command": "echo first; sleep 0.05; echo last" }"#,
    );
    // So the exit would overtake output still on its way
    host.slow_calls = vec![("continuousOutput", Duration::from_millis(200))];
    let host = run_handled_server(host, async |_, _, _| {});
    assert_eq!(
        output_chunks(&host),
        [
            ("first\n".to_string(), false),
            ("last\n".to_string(), false)
        ]
    );
    let log = host.log.borrow();
    let last_output = log
        .iter()
        .rposition(|l| l == "continuousOutput serve")
        .unwrap();
    assert!(
        last_output < position(&log, "continuousExit serve"),
        "{log:#?}"
    );
}

#[test]
fn a_handle_reads_a_server_s_output_only_while_js_wants_it() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["early"] }),
        r#"{ "command": "sleep 0.2; echo early; sleep 0.3; echo later" }"#,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        // As JS does when nothing subscribed in the turn it got the handle
        o.want_continuous_output(serve, false);
        logged(host, "publishReadiness serve").await;
        o.want_continuous_output(serve, true);
    });
    assert_eq!(output_chunks(&host), [("later\n".to_string(), false)]);
}

#[test]
fn a_handle_reads_the_headers_a_pty_prints_as_headers() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["two"] }),
        r#"{ "commands": ["sleep 0.3", "echo two"], "parallel": false }"#,
    );
    // A handle's start is the last task only under the TUI, as in JS
    let host = run_initiating_server(host, true, async |host, o| {
        logged(host, "setTaskReadiness serve").await;
        let serve = o.task_idx("serve").unwrap();
        let running = o.runs.running_task(serve).unwrap();
        o.watch_continuous_output(serve, &running, js_handle(host, "serve").unwrap());
    });
    let chunks = output_chunks(&host);
    let header = chunks
        .iter()
        .position(|(c, header)| *header && c.contains("echo two"));
    let output = chunks
        .iter()
        .position(|(c, header)| !*header && c.contains("two"));
    assert!(header.is_some() && header < output, "{chunks:#?}");
}

#[test]
fn a_caller_of_start_continuous_task_gets_a_server_run_here() {
    let workspace = tempfile::tempdir().unwrap();
    let (host, o) = orchestrator(
        planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"] }),
            SERVING,
        ),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        // As `runContinuousTasks` does first
        o.processor.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        o.kill_continuous_task(serve, None).await;
        o.continuous_task_exit_handled(serve).await;
    });
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 143);
}

#[test]
fn a_handle_kills_its_server_with_the_signal_it_gives() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "trap 'kill $p; echo got INT; exit 130' INT; echo serving; sleep 30 & p=$!; wait" }"#,
    );
    // So its exit is handled well after its process ends
    *host.cache.borrow_mut() = Some(Arc::new(FakeCache {
        keep_delay: Duration::from_millis(300),
        ..Default::default()
    }));
    let host = run_initiating_server(host, false, async |host, o| {
        logged(host, "publishReadiness serve").await;
        let serve = o.task_idx("serve").unwrap();
        o.kill_continuous_task(serve, Some(&ProcessSignal::Name("SIGINT".into())))
            .await;
        o.continuous_task_exit_handled(serve).await;
        position(&host.log.borrow(), "endTasks serve");
    });
    let output = kept(&host, "serve").unwrap();
    assert!(output.contains("got INT"), "{output:?}");
}

#[test]
fn a_kill_between_commands_ends_with_the_code_of_its_signal() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["first"] }),
        // Its output stays open after its process is reaped
        r#"{ "commands": ["(sleep 1 &); echo first", "sleep 30"], "parallel": false }"#,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        logged(host, "publishReadiness serve").await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        o.kill_continuous_task(serve, Some(&ProcessSignal::Name("SIGINT".into())))
            .await;
    });
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 130);
}

#[test]
fn a_handle_keeps_what_a_run_commands_ready_when_leaves_running() {
    let workspace = tempfile::tempdir().unwrap();
    let pid_file = workspace.path().join("pid");
    let options = format!(
        r#"{{ "command": "echo $$ > {}; echo serving; sleep 0.2; echo later; exec sleep 30", "readyWhen": "serving" }}"#,
        pid_file.display()
    );
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    run_handled_server(host, async move |host, o, serve| {
        logged(host, "continuousExit serve").await;
        // Its run ended at the match
        assert_eq!(handle_exits(host)[0]["code"], 0);
        // Its handle still hears it
        let later = || output_chunks(host).iter().any(|(c, _)| c.contains("later"));
        for _ in 0..50 {
            if later() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(later(), "{:#?}", host.log.borrow());
        // Nothing disposes under it
        let exit = o.continuous_task_exit_handled(serve);
        let waited = tokio::time::timeout(Duration::from_millis(100), exit).await;
        assert!(
            waited.is_err(),
            "its exit was handled with its command running"
        );
        // As `RunningNodeProcess.kill` waits for the exit
        o.kill_continuous_task(serve, Some(&ProcessSignal::Name("SIGINT".into())))
            .await;
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        let pid = nix::unistd::Pid::from_raw(pid.trim().parse().unwrap());
        assert!(
            nix::sys::signal::kill(pid, None).is_err(),
            "it runs after its handle's kill"
        );
    });
}

#[test]
fn a_handle_hears_what_a_ready_when_leaves_until_its_pipes_close() {
    let workspace = tempfile::tempdir().unwrap();
    // The command has exited by the match; its child still prints
    let options = r#"{ "command": "(sleep 0.2; echo serving; sleep 0.3; echo later) & exit 0", "readyWhen": "serving" }"#;
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        options,
    );
    let host = run_handled_server(host, async |host, o, serve| {
        // Nothing subscribed as the handle was returned
        o.want_continuous_output(serve, false);
        logged(host, "continuousExit serve").await;
        // Something subscribes after the exit
        o.want_continuous_output(serve, true);
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .expect("its commands never ended");
        assert!(o.runs.running_task(serve).is_none());
    });
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 0);
    let chunks = output_chunks(&host);
    assert!(
        !chunks.iter().any(|(c, _)| c.contains("serving")),
        "{chunks:?}"
    );
    assert!(
        chunks.iter().any(|(c, _)| c.contains("later")),
        "{chunks:?}"
    );
}

#[test]
fn a_handle_hears_what_a_ready_when_matched_before_its_exit_and_the_rest_after() {
    let workspace = tempfile::tempdir().unwrap();
    let options = r#"{ "command": "echo a; sleep 0.05; echo b; sleep 0.05; echo serving; sleep 0.3; echo later", "readyWhen": "serving" }"#;
    let host = FakeHost {
        chunk_delay: Duration::from_millis(100),
        ..planned_server(
            workspace.path(),
            json!({ "logMatches": ["serving"] }),
            options,
        )
    };
    let host = run_handled_server(host, async |_, _, _| {});
    let calls = host.calls.borrow();
    let exit = calls
        .iter()
        .position(|(kind, payload)| kind == "continuousOutput" && payload.get("exit").is_some())
        .unwrap();
    let chunk = |text: &str| {
        calls.iter().position(|(kind, payload)| {
            kind == "continuousOutput"
                && payload["output"].as_str().is_some_and(|o| o.contains(text))
        })
    };
    assert!(chunk("serving").unwrap() < exit, "{calls:#?}");
    assert!(chunk("later").unwrap() > exit, "{calls:#?}");
}

#[test]
fn servers_with_no_commands_or_a_plan_that_throws_stay_here() {
    let workspace = tempfile::tempdir().unwrap();
    let options = r#"{ "commands": [] }"#;
    let host = planned_server(workspace.path(), json!({ "logMatches": ["a"] }), options);
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 0);

    let options = r#"{ "commands": ["echo a"], "parallel": false, "readyWhen": "a" }"#;
    let host = planned_server(workspace.path(), json!({ "logMatches": ["a"] }), options);
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 1);
    let error = exit["terminalOutput"].as_str().unwrap().to_string();
    assert_eq!(output_chunks(&host), [(error, false)]);
}

#[test]
fn a_handle_s_kill_waits_for_what_a_ready_when_leaves_to_close() {
    let workspace = tempfile::tempdir().unwrap();
    let closed = workspace.path().join("closed");
    // An orphan the kill does not reach holds the pipes until `closed` exists
    let options = format!(
        r#"{{ "command": "echo serving; ( (i=0; while [ ! -e {} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; echo bye) & ); exec sleep 30", "readyWhen": "serving" }}"#,
        closed.display()
    );
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    let host = run_handled_server(host, async move |host, o, serve| {
        logged(host, "continuousExit serve").await;
        let close = tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            std::fs::write(&closed, "").unwrap();
        });
        let start = std::time::Instant::now();
        o.kill_continuous_task(serve, None).await;
        assert!(start.elapsed() >= Duration::from_millis(250));
        close.await.unwrap();
    });
    assert!(output_chunks(&host).iter().any(|(c, _)| c.contains("bye")));
}

#[test]
fn a_kept_output_whose_size_cannot_be_read_warns() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "echo serving" }"#,
    );
    *host.cache.borrow_mut() = Some(Arc::new(FakeCache {
        failing: vec!["terminal_output_size"],
        ..Default::default()
    }));
    let traced = Traced::default();
    let _guard = traced.capture();
    run_handled_server(host, async |_, _, _| {});
    assert_eq!(
        traced.messages(),
        [
            "Could not keep the output of serve",
            "",
            "terminal_output_size failed"
        ]
    );
}

#[test]
fn a_handle_hears_its_exit_even_when_its_output_cannot_be_kept() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "echo serving" }"#,
    );
    // No `terminalOutputs` directory to write into
    *host.cache.borrow_mut() = Some(Arc::new(FakeCache {
        directory: Some(workspace.path().join("missing").to_string_lossy().into()),
        ..Default::default()
    }));
    let traced = Traced::default();
    let _guard = traced.capture();
    let host = run_handled_server(host, async |_, _, _| {});
    let errors = traced.messages();
    assert!(
        errors
            .iter()
            .any(|e| e.starts_with("Failed to keep the output of serve")),
        "{errors:?}"
    );
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 0);
}
