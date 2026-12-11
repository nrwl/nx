//! Servers this process runs: their start, kill, checks and stops

use super::*;

#[test]
fn a_continuous_dependency_runs_here_until_nothing_needs_it() {
    let events = Arc::new(Mutex::new(vec![]));
    let cache = Arc::new(FakeCache {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let host = FakeHost {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        false,
        false,
        &[("serve", NONE), ("app", &["~serve"]), ("slowest", NONE)],
        2,
        false,
    );
    let events = events.lock().unwrap().clone();
    // Not at the end of the run: `slowest` still runs
    assert!(
        position(&events, "keep h-serve") < position(&events, "postRunSteps slowest"),
        "{events:#?}"
    );
    let output = kept(&host, "serve").unwrap();
    assert!(
        output.starts_with("> echo serving; sleep 30\r\n\r\nserving\n"),
        "{output:?}"
    );
    let results = post_run_results(&host);
    assert_eq!(results["app"].0["code"], 0);
}

#[test]
fn only_a_continuous_dependency_is_told_it_is_one() {
    let workspace = tempfile::tempdir().unwrap();
    let output = |dependencies: &[&str]| {
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin")]),
            continuous_dependencies: dependencies.iter().map(|d| d.to_string()).collect(),
            run_commands_options: HashMap::from([(
                "serve".to_string(),
                r#"{ "overrides": {}, "options": { "command": "echo serving=$NX_CONTINUOUS_DEPENDENCY; sleep 30" } }"#.to_string(),
            )]),
            ..Default::default()
        };
        let host = run_on(
            host,
            Arc::default(),
            false,
            false,
            &[("serve", NONE), ("slow", &["~serve"])],
            2,
            false,
        );
        kept(&host, "serve").unwrap()
    };
    let on = output(&["serve"]);
    assert!(on.contains("serving=true\n"), "{on:?}");
    assert!(output(&[]).contains("serving=\n"));
}

#[test]
fn a_server_nx_stops_gets_no_non_zero_warning() {
    let workspace = tempfile::tempdir().unwrap();
    for options in [
        r#"{ "command": "echo serving; sleep 30" }"#,
        r#"{ "commands": ["echo serving; sleep 30", "sleep 30"], "parallel": true }"#,
        // Only the command that settles first reports its output
        r#"{ "commands": ["echo serving; sleep 30", "echo serving; sleep 30"], "parallel": true, "readyWhen": "never" }"#,
    ] {
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin")]),
            run_commands_options: HashMap::from([(
                "serve".to_string(),
                format!(r#"{{ "overrides": {{}}, "options": {options} }}"#),
            )]),
            ..Default::default()
        };
        let host = run_on(
            host,
            Arc::default(),
            false,
            false,
            &[("serve", NONE), ("slow", &["~serve"])],
            2,
            false,
        );
        let output = kept(&host, "serve").unwrap();
        assert!(output.contains("serving\n"), "{output:?}");
        assert!(!output.contains("non-zero status code"), "{output:?}");
    }
}

#[test]
fn the_end_of_a_run_waits_for_a_killed_server_to_leave_its_output() {
    let cache = Arc::new(FakeCache {
        keep_delay: Duration::from_millis(300),
        ..Default::default()
    });
    let host = run_on(
        FakeHost::default(),
        cache,
        false,
        false,
        &[("serve", NONE), ("app", NONE)],
        2,
        false,
    );
    assert!(kept(&host, "serve").is_some());
}

#[test]
fn a_planned_server_warns_it_is_unchecked_once_it_has_started() {
    // As a pty opens off this thread, the start yields before the process
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(50))],
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-unchecked", NONE), ("app", &["~serve-unchecked"])],
        1,
        false,
    );
    let log = host.log.borrow().clone();
    let [warning] = errors_logged(&host).try_into().unwrap();
    // The TUI drops what is appended to a pane before the process starts
    assert!(
        position(&log, "taskProcessStarted serve-unchecked") < logged_at(&host, &warning),
        "{log:#?}"
    );
}

#[test]
fn a_server_killed_while_it_starts_does_not_keep_running() {
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(200))],
        ..Default::default()
    };
    let started = std::time::Instant::now();
    run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("app", &["~serve-streamed"])],
        1,
        false,
    );
    // Its 30s sleep would hold the runtime's end
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn a_readiness_report_that_fails_warns_and_the_run_goes_on() {
    let (host, result) = run_ready_on_start_server(FakeHost {
        failing_calls: vec!["setTaskReadiness"],
        ..Default::default()
    });
    result.unwrap();
    let warnings = calls_of(&host, "warn");
    assert!(
        warnings
            .iter()
            .any(|w| w["title"] == "setTaskReadiness failed"),
        "{warnings:#?}"
    );
    assert!(post_run_results(&host).contains_key("app"));
}

#[test]
fn rust_probes_a_server_and_records_its_readiness() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (life_cycles, heard) = crate::native::tasks::life_cycles::tests::hearing();
    let host = run_probed_server(
        FakeHost {
            life_cycles: Some(life_cycles),
            ..Default::default()
        },
        json!({ "port": port, "host": "127.0.0.1", "timeout": 5000, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
    // Only Ready reaches them; the life cycles have no use for Pending
    assert!(heard.lock().unwrap().contains(&"ready serve".to_string()));
}

#[test]
fn a_waited_server_s_failed_check_reaches_the_task_results_with_its_reason() {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let host = run_probed_server(
        FakeHost {
            waited_producers: HashSet::from(["serve".to_string()]),
            ..Default::default()
        },
        json!({ "port": port, "host": "127.0.0.1", "timeout": 200, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    let (_, serve) = js_task_results(&host)
        .into_iter()
        .rfind(|(id, _)| id == "serve")
        .unwrap();
    assert_eq!(
        (&serve["status"], &serve["code"]),
        (&json!("failure"), &json!(1))
    );
    assert!(
        serve["terminalOutput"]
            .as_str()
            .is_some_and(|o| o.contains("did not become ready within 200ms")),
        "{serve}"
    );
}

#[test]
fn a_probe_that_times_out_fails_the_check() {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let host = run_probed_server(
        FakeHost::default(),
        json!({ "port": port, "host": "127.0.0.1", "timeout": 200, "interval": 20 }),
        async |host, _| logged(host, "publishReadiness serve").await,
    );
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 2 })
        ]
    );
}

#[test]
fn a_signal_reaches_the_server_here() {
    use tokio::io::AsyncWriteExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ready.sock").to_string_lossy().to_string();
    let host = FakeHost {
        workspace: Some(dir.path().into()),
        ready_signal_socket: Some(Ok(path.clone())),
        run_commands_options: HashMap::from([(
            "serve".to_string(),
            r#"{ "overrides": {}, "options": { "command": "echo \"$NX_READY_SIGNAL_SOCKET $NX_READY_SIGNAL_TASK\"; sleep 30" } }"#.to_string(),
        )]),
        ..Default::default()
    };
    let socket = path.clone();
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async move |host, o| {
            let message = json!({
                "type": "TO_PARENT_FROM_CHILDREN",
                "message": { "type": "nx-ready-signal:ready", "taskId": "serve", "url": "http://ready.test:1/" },
            })
            .to_string();
            let mut client = tokio::net::UnixStream::connect(&socket).await.unwrap();
            let frame = format!("NX_MSG_{}:{message}", message.len());
            client.write_all(frame.as_bytes()).await.unwrap();
            logged(host, "publishReadiness serve").await;
            assert_eq!(
                o.readiness
                    .ready_urls
                    .borrow()
                    .get("serve")
                    .map(String::as_str),
                Some("http://ready.test:1/")
            );
        },
    );
    let output = kept(&host, "serve").unwrap();
    assert!(output.contains(&format!("\n{path} serve\n")), "{output:?}");
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [
            json!({ "taskId": "serve", "status": 0 }),
            json!({ "taskId": "serve", "status": 1 })
        ]
    );
    assert!(!std::path::Path::new(&path).exists());
}

#[test]
fn a_server_whose_signal_socket_failed_never_starts() {
    let host = FakeHost {
        ready_signal_socket: Some(Err("No socket for you.".into())),
        ..Default::default()
    };
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0].to_string().contains("No socket for you."),
        "{printed:#?}"
    );
}

#[test]
fn a_server_whose_signal_socket_cannot_listen_never_starts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir
        .path()
        .join("missing/ready.sock")
        .to_string_lossy()
        .to_string();
    let host = FakeHost {
        ready_signal_socket: Some(Ok(path.clone())),
        ..Default::default()
    };
    let host = run_probed_server(
        host,
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0].to_string().contains(&format!("listen {path}: ")),
        "{printed:#?}"
    );
}

#[test]
fn a_stop_cancels_a_probe_here() {
    let workspace = tempfile::tempdir().unwrap();
    let pidfile = workspace.path().join("pid");
    let check = format!("echo $$ > '{}'; exec sleep 30", pidfile.display());
    let started = std::time::Instant::now();
    let host = run_probed_server(
        FakeHost {
            workspace: Some(workspace.path().into()),
            ..Default::default()
        },
        json!({ "command": check, "timeout": 60000 }),
        async |_, _| {
            while !pidfile.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        },
    );
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid: i32 = std::fs::read_to_string(&pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let alive = nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok();
    assert!(!alive, "the check still runs");
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 0 })]
    );
}

#[test]
fn a_stop_during_a_start_leaves_no_probe_to_run() {
    let workspace = tempfile::tempdir().unwrap();
    let attempts = workspace.path().join("attempts");
    let check = format!("echo x >> '{}'; false", attempts.display());
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        slow_calls: vec![("startTasks", Duration::from_millis(500))],
        ready_whens: HashMap::from([(
            "serve-streamed".to_string(),
            json!({ "command": check, "timeout": 3000, "interval": 20 }),
        )]),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("slowest", &["~serve-streamed"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        let stop = async {
            logged(&host, "startTasks serve-streamed").await;
            o.request_stop();
            o.cleanup().await.unwrap();
            // Past the start's return, where a probe would begin
            tokio::time::sleep(Duration::from_secs(1)).await;
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
    });
    assert!(!attempts.exists());
}

#[test]
fn a_server_planned_here_that_picks_its_port_is_ready_once_started() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(workspace.path(), json!({ "port": 0 }), SERVING);
    let host = run_server(host, async |host, _| {
        logged(host, "publishReadiness serve").await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 1 })]
    );
}

#[test]
fn a_server_given_no_signal_socket_never_starts() {
    let host = run_probed_server(
        FakeHost::default(),
        json!({ "signal": true, "timeout": 5000 }),
        async |_, _| {},
    );
    assert_never_started(&host);
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0]["terminalOutput"]
            .as_str()
            .unwrap()
            .contains(&cannot_run_message(
                "serve",
                "Nx gave this run no socket for ready signals"
            )),
        "{printed:#?}"
    );
}

#[test]
fn a_check_here_starts_its_clock_once_its_process_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["never printed"], "timeout": 1 }),
        SERVING,
    );
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.waited_producers = HashSet::from([id.clone()]);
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
    let [failure] = errors_logged(&host)
        .try_into()
        .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()));
    assert_eq!(
        failure,
        ready_when::timeout_message(&id, 1, "logMatches \"never printed\"")
    );
    // After the logged command and its header
    let log = host.log.borrow();
    let writes: Vec<usize> = (0..log.len())
        .filter(|&i| log[i].starts_with("writeTaskOutput"))
        .collect();
    let pending = position(&log, &format!("setTaskReadiness {id}"));
    assert!(pending > writes[1], "{log:#?}");
}

#[test]
fn a_server_whose_run_panics_before_it_starts_stops_the_run() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = planned_server(workspace.path(), json!({ "port": 4999 }), SERVING);
    // Streamed, so its run writes its header before it spawns
    let id = "serve-streamed-here".to_string();
    host.run_commands_options = HashMap::from([(
        id.clone(),
        format!(r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {SERVING} }}"#),
    )]);
    let inputs = host.ready_when_inputs.remove("serve").unwrap();
    host.ready_when_inputs.insert(id.clone(), inputs);
    host.panicking_chunk = Some("echo serving");
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed-here", NONE)],
        1,
        false,
    );
    let ran = block_on(async {
        tokio::time::timeout(Duration::from_secs(5), o.run())
            .await
            .unwrap_or_else(|_| panic!("{:#?}", host.log.borrow()))
    });
    assert_eq!(
        ran.err().map(|e| e.to_string()).as_deref(),
        Some("The task orchestrator panicked: wrote echo serving")
    );
    assert!(o.stop_requested());
}

#[test]
fn a_stop_before_a_server_s_probe_spawns_never_marks_it_pending() {
    stop_a_server_around_its_probe(false);
}

#[test]
fn a_stop_while_a_server_s_probe_runs_never_marks_it_pending() {
    stop_a_server_around_its_probe(true);
}

#[test]
fn a_stop_kills_a_planned_server_still_starting() {
    let host = FakeHost {
        slow_calls: vec![("setTaskReadiness", Duration::from_millis(300))],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[
            ("serve-ready-on-start", NONE),
            ("app", &["~serve-ready-on-start"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        // Its plan has come, and its entry waits on this call
        let stop = async {
            while !host
                .log
                .borrow()
                .iter()
                .any(|l| l == "setTaskReadiness serve-ready-on-start")
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            o.request_stop();
            o.cleanup().await.unwrap();
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
        let runs: Vec<_> = o.continuous.runs();
        tokio::time::timeout(Duration::from_secs(3), futures::future::join_all(runs))
            .await
            .expect("its run ends");
    });
    assert!(kept(&host, "serve-ready-on-start").is_some());
}

#[test]
fn a_server_planned_while_the_run_stops_never_starts() {
    let host = FakeHost {
        slow_calls: vec![("startTasks", Duration::from_millis(300))],
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve-streamed", NONE), ("app", &["~serve-streamed"])],
        1,
        false,
    );
    let started = std::time::Instant::now();
    block_on(async {
        o.init().await.unwrap();
        let stop = async {
            logged(&host, "startTasks serve-streamed").await;
            o.request_stop();
            o.cleanup().await.unwrap();
        };
        let (ran, ()) = futures::join!(
            tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 1)),
            stop
        );
        ran.expect("the run finishes").unwrap();
        // What is left of the start runs out
        tokio::time::sleep(Duration::from_millis(500)).await;
    });
    // A server it started would hold the runtime's end for its 30s
    assert!(started.elapsed() < Duration::from_secs(3));
    if let Some(output) = kept(&host, "serve-streamed") {
        assert_eq!(output, "");
    }
}

#[test]
fn a_continuous_task_that_exits_while_needed_fails() {
    let events = Arc::new(Mutex::new(vec![]));
    let cache = Arc::new(FakeCache {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    });
    let host = FakeHost {
        events: Some(Arc::clone(&events)),
        ..Default::default()
    };
    let host = run_on(
        host,
        cache,
        false,
        false,
        &[("serve-crash", NONE), ("slow", &["~serve-crash"])],
        1,
        false,
    );
    let events = events.lock().unwrap().clone();
    // Its row goes first, so a failed write cannot strand it
    assert!(
        position(&events, "releaseRow serve-crash") < position(&events, "keep h-serve-crash"),
        "{events:#?}"
    );
    let output = kept(&host, "serve-crash").unwrap();
    assert!(
        output.starts_with("> echo up; exit 3\r\n\r\nup\n"),
        "{output:?}"
    );
    let errors = calls_of(&host, "log");
    assert!(
        errors.iter().any(|e| e
            .to_string()
            .contains("is continuous but exited with code 3")),
        "{errors:?}"
    );
}

#[test]
fn nx_stays_when_a_pty_fork_a_signal_ended_runs_in_the_tui() {
    let _real_pty = crate::native::pseudo_terminal::pseudo_terminal::lock_real_pty();
    let tasks = [("fork-pty-interrupted", NONE)];
    let (host, o) = orchestrator_with(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &tasks,
        1,
        false,
        |config, _| config.tui_enabled = true,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert!(calls_of(&host, "exitProcess").is_empty());
    assert_eq!(
        post_run_results(&host)["fork-pty-interrupted"].0["code"],
        130
    );
}

#[test]
fn rust_resolves_and_probes_the_ready_when_of_a_server_it_plans() {
    let workspace = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let host = planned_server(
        workspace.path(),
        json!({ "port": port, "host": "127.0.0.1", "interval": 20 }),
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
