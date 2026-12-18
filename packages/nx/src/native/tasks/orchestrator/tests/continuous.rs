//! Continuous tasks: servers, readiness, handles and shared running tasks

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
fn a_command_check_here_reads_the_options_in_js_order_after_their_warnings() {
    let workspace = tempfile::tempdir().unwrap();
    let file = workspace.path().join("options.json");
    let check = format!("printf %s \"$NX_TASK_OPTIONS\" > '{}'", file.display());
    let host = planned_server(
        workspace.path(),
        json!({ "command": check, "interval": 20 }),
        r#"{ "command": "echo serving; sleep 30", "color": true, "cwd": "." }"#,
    );
    let (host, warned) = warned(|| {
        run_server(host, async |host, _| {
            logged(host, "publishReadiness serve").await
        })
    });
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        r#"{"command":"echo serving; sleep 30","color":true,"cwd":"."}"#
    );
    assert!(calls_of(&host, "log").is_empty());
    assert_eq!(warned, ["Option \"color\" is deprecated: Use FORCE_COLOR."]);
}

#[test]
fn a_server_s_option_warnings_are_logged_when_nx_tui_is_set_but_no_tui_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        r#"{ "command": "echo serving; sleep 30", "color": true }"#,
    );
    let tasks = [("serve", NONE), ("slowest", &["~serve"][..])];
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &tasks,
        1,
        false,
        |config, _| config.tui_enabled = true,
    );
    let (_, warned) = warned(|| {
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 1).await.unwrap();
            logged(&host, "publishReadiness serve").await;
            o.request_stop();
            o.cleanup().await.unwrap();
        })
    });
    // JS's `logger.warn` writes it, and only a TUI's patched streams drop it
    assert_eq!(warned, ["Option \"color\" is deprecated: Use FORCE_COLOR."]);
}

#[test]
fn a_run_commands_check_here_reads_the_env_its_command_runs_with() {
    let workspace = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let options =
        format!(r#"{{ "command": "echo serving; sleep 30", "env": {{ "PORT": "{port}" }} }}"#);
    let host = planned_server(
        workspace.path(),
        json!({ "port": "{env.PORT}", "host": "127.0.0.1", "interval": 20 }),
        &options,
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
fn a_server_whose_options_js_rejects_fails_before_it_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "port": 4999 }),
        r#"{ "command": "echo serving; sleep 30", "color": true, "port": "near" }"#,
    );
    let host = run_server(host, async |_, _| {});
    let printed = calls_of(&host, "printTaskTerminalOutput");
    assert!(
        printed[0]
            .to_string()
            .contains("Property 'port' does not match the schema"),
        "{printed:#?}"
    );
}

#[test]
fn an_invalid_ready_when_leaves_a_server_planned_here_unchecked() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server(
        workspace.path(),
        json!({ "url": "{env.NX_NO_URL}" }),
        SERVING,
    );
    let warning = unchecked_warning(
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value.",
    );
    let host = run_server(host, async |host, _| logged_message(host, &warning).await);
    assert_eq!(errors_logged(&host), [warning]);
    assert!(calls_of(&host, "setTaskReadiness").is_empty());
}

#[test]
fn a_waited_server_whose_ready_when_is_invalid_fails_before_it_starts() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "url": "{env.NX_NO_URL}" }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value."
    );
}

#[test]
fn a_server_whose_check_reads_an_env_it_cannot_build_fails_before_its_wait() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = format!(
        r#"{{ "command": "echo serving; sleep 30", "envFile": "{}" }}"#,
        missing.display()
    );
    // Not waited: only an `InvalidReadyWhenError` is survived
    let host = FakeHost {
        ready_producers: HashMap::from([("serve".to_string(), vec!["elsewhere".to_string()])]),
        producer_ready_whens: unread_producer("elsewhere", "The wait was reached."),
        ..planned_server(
            workspace.path(),
            json!({ "url": "http://localhost:{env.PORT}" }),
            &options,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        format!(
            "Cannot open {}: {}",
            missing.display(),
            std::fs::read(&missing).unwrap_err()
        )
    );
}

#[test]
fn a_server_no_one_holds_still_fails_on_an_env_its_check_cannot_build() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = format!(
        r#"{{ "command": "echo serving; sleep 30", "envFile": "{}" }}"#,
        missing.display()
    );
    let host = planned_server(
        workspace.path(),
        json!({ "url": "http://localhost:{env.PORT}" }),
        &options,
    );
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        format!(
            "Cannot open {}: {}",
            missing.display(),
            std::fs::read(&missing).unwrap_err()
        )
    );
}

#[test]
fn a_server_whose_check_reads_an_env_rust_cannot_build_cannot_run() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        ready_producers: HashMap::from([("serve".to_string(), vec!["elsewhere".to_string()])]),
        producer_ready_whens: unread_producer("elsewhere", "The wait was reached."),
        ..planned_server(
            workspace.path(),
            json!({ "url": "http://localhost:{env.PORT}" }),
            r#"{ "command": "echo serving; sleep 30", "env": { "PORT": 1 } }"#,
        )
    };
    let host = run_server(host, async |_, _| {});
    assert_cannot_run(&host, "An env value is not a string");
}

#[test]
fn a_waited_server_whose_check_fails_even_with_a_url_fails_before_its_wait() {
    let workspace = tempfile::tempdir().unwrap();
    let host = waiting_on_a_url_producer(
        workspace.path(),
        json!({ "url": "{env.NX_READY_URL}{env.NX_NO_URL}" }),
        true,
    );
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    // The error with a URL, as JS throws the last
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{env.NX_NO_URL}\" has no value."
    );
}

#[test]
fn a_waited_server_whose_check_passes_with_a_url_waits_for_it() {
    let workspace = tempfile::tempdir().unwrap();
    let host = waiting_on_a_url_producer(
        workspace.path(),
        json!({ "url": "{env.NX_READY_URL}" }),
        true,
    );
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(printed["terminalOutput"], "The wait was reached.");
}

#[test]
fn an_unwaited_server_whose_check_fails_still_waits() {
    let workspace = tempfile::tempdir().unwrap();
    let host =
        waiting_on_a_url_producer(workspace.path(), json!({ "url": "{env.NX_NO_URL}" }), false);
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(printed["terminalOutput"], "The wait was reached.");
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
fn a_shared_server_whose_option_defaults_nest_deeper_than_serde_reads_fails_with_why() {
    let workspace = tempfile::tempdir().unwrap();
    // Each level of `a` gets the default `b`, 110 deep
    let deep_default = "{\"b\":".repeat(110) + "1" + &"}".repeat(110);
    let schema = format!(
        r##"{{ "definitions": {{ "node": {{ "type": "object", "properties": {{
                 "a": {{ "$ref": "#/definitions/node" }},
                 "b": {{ "type": "object", "default": {deep_default} }} }} }} }},
             "properties": {{ "a": {{ "$ref": "#/definitions/node" }} }} }}"##
    );
    let options = format!(
        r#"{{ "a": {}{{}}{} }}"#,
        "{\"a\":".repeat(60),
        "}".repeat(60)
    );
    // Read here through the shared check, which plans nothing
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Ready)))),
        ..planned_server_with_schema(workspace.path(), json!({ "port": 4999 }), &options, &schema)
    };
    let host = run_server(host, async |_, _| {});
    assert_cannot_run(&host, "its options nest deeper than Rust reads");
}

#[test]
fn a_number_json_cannot_carry_reads_as_null() {
    // `--port=1e999`, which the schema reads as a number
    let inputs = r#"{ "overrides": { "port": "1e999" }, "configuration": "", "options": {},
         "readyWhen": { "port": 0 }, "runCommands": true, "schema": 0,
         "projectRoot": "apps/serve", "projectName": "serve", "relativeCwd": "" }"#;
    let schema: JsValue = serde_json::from_str(SERVE_SCHEMA).unwrap();
    let inputs = parse_inputs(inputs, &[Some(Arc::new(schema))]).unwrap();
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    let serve = o.task_idx("serve").unwrap();
    let data = block_on(o.launcher.ready_when_data(&o.id(serve), &inputs))
        .unwrap()
        .unwrap();
    assert_eq!(data.options["port"], json!(null));
}

#[test]
fn a_server_whose_options_rust_does_not_mirror_fails_with_why() {
    let workspace = tempfile::tempdir().unwrap();
    let host = planned_server_with_schema(
        workspace.path(),
        json!({ "port": 0 }),
        SERVING,
        r#"{ "properties": 5 }"#,
    );
    let host = run_server(host, async |_, _| {});
    assert_cannot_run(&host, "JS reads properties that are not an object");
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
fn parses_the_ready_when_inputs_js_sends() {
    // `native-task-orchestrator.spec.ts` checks JS sends this
    let json = include_str!("../fixtures/ready-when-inputs.json");
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let config = ReadyWhen::parse_for(&json!({ "port": "{options.port}" }), "web", "serve");
    let inputs = ReadyWhenInputs::parse(json, &[Some(Arc::new(schema))], config).unwrap();
    let (_, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    // Its options, configuration and overrides merged
    let serve = o.task_idx("serve").unwrap();
    let data = block_on(o.launcher.ready_when_data(&o.id(serve), &inputs))
        .unwrap()
        .unwrap();
    let check = ready_when::normalize(&inputs.config, "serve", &data, Ok(&HashMap::new()))
        .unwrap()
        .unwrap()
        .check;
    assert!(
        matches!(check, ready_when::ReadyCheck::Port { port: 4300, .. }),
        "{check:?}"
    );
}

#[test]
fn warns_of_a_producer_s_deprecated_options_for_each_waiter() {
    let schema: JsValue = serde_json::from_str(
        r#"{ "properties": { "color": { "type": "boolean", "x-deprecated": "Use FORCE_COLOR." } } }"#,
    )
    .unwrap();
    let schemas = [Some(Arc::new(schema))];
    let json = json!({
        "overrides": {}, "configuration": "", "options": { "port": 4400, "color": true },
        "readyWhen": { "port": "{options.port}" }, "runCommands": false, "schema": 0,
        "projectRoot": "", "projectName": "app", "relativeCwd": "",
    });
    let host = FakeHost {
        producer_ready_whens: HashMap::from([(
            "app:serve".to_string(),
            ProducerReadyWhen {
                has_config: true,
                inputs: parse_inputs(&json.to_string(), &schemas).map(Arc::new),
                error: None,
            },
        )]),
        ..Default::default()
    };
    let (_, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    // `getReadyWhenWait` combines the options again for each waiter
    let (_, warned) = warned(|| {
        block_on(async {
            o.launcher.producer_wait("app:serve").await;
            o.launcher.producer_wait("app:serve").await;
        })
    });
    let warning = "Option \"color\" is deprecated: Use FORCE_COLOR.";
    assert_eq!(warned, [warning, warning]);
}

#[test]
fn reads_the_wait_of_a_producer_outside_the_graph() {
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let schemas = [Some(Arc::new(schema))];
    let producer = |ready_when: Value| {
        let json = json!({
            "overrides": {}, "configuration": "", "options": { "port": 4400 },
            "readyWhen": ready_when, "runCommands": false, "schema": 0,
            "projectRoot": "", "projectName": "app", "relativeCwd": "",
        });
        ProducerReadyWhen {
            has_config: true,
            inputs: parse_inputs(&json.to_string(), &schemas).map(Arc::new),
            error: None,
        }
    };
    let host = FakeHost {
        producer_ready_whens: HashMap::from([
            (
                "app:serve".to_string(),
                producer(json!({ "port": "{options.port}", "timeout": 5000 })),
            ),
            ("app:bad".to_string(), producer(json!({ "port": true }))),
            ("app:none".to_string(), ProducerReadyWhen::default()),
        ]),
        ..Default::default()
    };
    let (_, o) = orchestrator(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let ProducerWait::Wait(wait) = block_on(o.launcher.producer_wait("app:serve")) else {
        panic!("no wait");
    };
    assert_eq!(wait.timeout, Duration::from_millis(5000));
    assert_eq!(
        wait.timeout_message,
        ready_when::timeout_message("app:serve", 5000, "port 4400")
    );
    let ProducerWait::Invalid {
        message,
        invalid_ready_when,
        elsewhere_wait,
    } = block_on(o.launcher.producer_wait("app:bad"))
    else {
        panic!("not invalid");
    };
    assert_eq!(
        message,
        "Target \"serve\" in project \"app\" has an invalid \"readyWhen\"."
    );
    assert!(invalid_ready_when);
    assert_eq!(elsewhere_wait.timeout, Duration::from_millis(600_000));
    assert_eq!(
        elsewhere_wait.timeout_message,
        ready_when::timeout_message("app:bad", 600_000, "invalid")
    );
    assert!(matches!(
        block_on(o.launcher.producer_wait("app:none")),
        ProducerWait::None
    ));
    assert!(matches!(
        block_on(o.launcher.producer_wait("app:unknown")),
        ProducerWait::None
    ));
}

#[test]
fn rust_parses_no_ready_when_whose_fallbacks_nest_deeper_than_it_reads() {
    let input = |port: String| {
        let config = json!({ "port": port }).to_string();
        let json = format!(
            r#"{{ "overrides": {{}}, "options": {{}}, "readyWhen": {config}, "runCommands": true,
                 "schema": 0, "projectRoot": "", "projectName": "serve", "relativeCwd": "" }}"#
        );
        parse_inputs(&json, &[Some(Arc::new(JsValue::Null))])
    };
    let nested = |depth: usize| "{options.unset ?? ".repeat(depth) + "4200" + &"}".repeat(depth);
    assert!(input(nested(64)).is_some());
    assert!(input(nested(65)).is_none());
}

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
        o.watch_continuous_output(
            o.task_idx("serve").unwrap(),
            js_handle(host, "serve").unwrap(),
        );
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
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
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
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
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
        o.kill_continuous_task(serve, Some(&Either::A("SIGINT".into())))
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
        assert!(o.launcher.spawned(serve).is_none());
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
    assert!(output_chunks(&host).is_empty());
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
fn a_server_s_check_reads_its_env_file_only_as_js_builds_it() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = format!(
        r#"{{ "command": "echo serving; sleep 30", "envFile": "{}" }}"#,
        missing.display()
    );
    let enoent = format!(
        "Cannot open {}: {}",
        missing.display(),
        std::fs::read(&missing).unwrap_err()
    );
    // A check that reads no env leaves the error to the run
    let host = planned_server(
        workspace.path(),
        json!({ "logMatches": ["serving"] }),
        &options,
    );
    let host = run_handled_server(host, async |_, _, _| {});
    let [exit] = handle_exits(&host).try_into().unwrap();
    assert_eq!(exit["code"], 1);
    assert!(exit["terminalOutput"].as_str().unwrap().contains(&enoent));
    // One that reads it fails the server before it starts, as `env()` throws
    let (host, o) = orchestrator(
        planned_server(
            workspace.path(),
            json!({ "url": "http://localhost:{env.PORT}" }),
            &options,
        ),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
    );
    let start = block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        o.processor.process_tasks(&[serve]);
        o.start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap()
    });
    assert!(
        matches!(&start, super::super::StartOutcome::Noop(output) if output.contains(&enoent)),
        "{:#?}",
        host.log.borrow()
    );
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

#[test]
fn rust_reads_the_ready_when_of_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Ready)))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
    let host = run_server(host, async |host, _| {
        logged_message(host, WAITING_ELSEWHERE).await
    });
    assert_eq!(
        calls_of(&host, "setTaskReadiness"),
        [json!({ "taskId": "serve", "status": 1 })]
    );
}

#[test]
fn a_waited_server_another_process_runs_times_out_while_its_row_is_not_ready() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Pending)))),
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "port": 4999, "timeout": 300 }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let failure = ready_when::timeout_message("serve", 300, "port 4999");
    assert_eq!(errors_logged(&host), [failure.as_str()]);
    let [ended] = calls_of(&host, "endTasks").try_into().unwrap();
    assert_eq!(ended["results"][0]["terminalOutput"], failure);
}

#[test]
fn a_waited_server_another_process_runs_fails_on_an_invalid_ready_when() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhere(TaskReadiness::Ready)))),
        waited_producers: HashSet::from(["serve".to_string()]),
        ..planned_server(
            workspace.path(),
            json!({ "url": "{options.nope}" }),
            SERVING,
        )
    };
    let host = run_server(host, async |_, _| {});
    let [printed] = calls_of(&host, "printTaskTerminalOutput")
        .try_into()
        .unwrap();
    assert_eq!(
        printed["terminalOutput"],
        "Task \"serve\" has an invalid \"readyWhen\": \"{options.nope}\" has no value."
    );
}

#[test]
fn a_server_another_process_runs_exits_once_its_row_is_gone() {
    let workspace = tempfile::tempdir().unwrap();
    let running = Rc::new(Cell::new(true));
    let (host, o) = orchestrator_with(
        served_elsewhere(workspace.path(), &running),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        // So the run ends only with its exit
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
        },
    );
    block_on(async {
        o.init().await.unwrap();
        let gone = async {
            logged_message(&host, WAITING_ELSEWHERE).await;
            // Past a few polls that find its row
            tokio::time::sleep(Duration::from_millis(350)).await;
            assert!(!host.log.borrow().contains(&"endTasks serve".to_string()));
            running.set(false);
        };
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let (ran, ()) = tokio::join!(run, gone);
        ran.expect("the run never saw serve exit").unwrap();
    });
    position(&host.log.borrow(), "endTasks serve");
}

#[test]
fn a_server_another_process_runs_is_still_heard_ending_after_dispose() {
    let workspace = tempfile::tempdir().unwrap();
    let running = Rc::new(Cell::new(true));
    let (host, o) = orchestrator_with(
        served_elsewhere(workspace.path(), &running),
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |_, _| {},
    );
    // The thread's runtime ends once `serve_jobs` returns
    block_on(async {
        o.init().await.unwrap();
        let serve = o.task_idx("serve").unwrap();
        let start = o
            .start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        assert!(matches!(start, super::super::StartOutcome::Shared));
        let (jobs, rx) = tokio::sync::mpsc::unbounded_channel();
        // `dispose()`
        drop(jobs);
        let gone = async {
            logged_message(&host, WAITING_ELSEWHERE).await;
            running.set(false);
        };
        let served = tokio::time::timeout(
            Duration::from_secs(5),
            super::super::napi::serve_jobs(Rc::clone(&o), rx),
        );
        let (served, ()) = tokio::join!(served, gone);
        served.expect("the thread outlived the watch");
    });
    position(&host.log.borrow(), "endTasks serve");
}

#[test]
fn a_watch_that_cannot_read_the_rows_warns_once_and_keeps_polling() {
    let workspace = tempfile::tempdir().unwrap();
    // Running at start, then failed reads until the row is gone
    let reads = Rc::new(RefCell::new([true].into_iter().collect()));
    let (_host, o) = orchestrator_with(
        FakeHost {
            running_tasks: RefCell::new(Some(Box::new(ServeElsewhereReads(Rc::clone(&reads))))),
            ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
        },
        Arc::default(),
        false,
        false,
        &[("serve", NONE)],
        1,
        false,
        |config, _| {
            config.initiating_task_ids.insert("serve".into());
        },
    );
    let traced = Traced::default();
    let _guard = traced.capture();
    let failed = || {
        traced
            .messages()
            .iter()
            .any(|e| e == "Failed to watch serve: database is locked")
    };
    block_on(async {
        o.init().await.unwrap();
        let run = tokio::time::timeout(Duration::from_secs(5), o.run_loops(1, 1));
        let recovered = async {
            let warned = async {
                while !failed() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(5), warned)
                .await
                .expect("the watch warned");
            tokio::time::sleep(Duration::from_millis(250)).await;
            reads.borrow_mut().push_back(false);
        };
        let (ran, ()) = tokio::join!(run, recovered);
        ran.expect("the watch stopped at the error").unwrap();
    });
    let warnings = traced
        .messages()
        .iter()
        .filter(|e| e.starts_with("Failed to watch"))
        .count();
    assert_eq!(warnings, 1);
}

#[test]
fn cleanup_detaches_from_a_server_another_process_runs() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("serve", NONE), ("slowest", &["~serve"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.request_stop();
        o.cleanup().await.unwrap();
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_handle_to_a_server_elsewhere_is_watched_here_until_it_detaches() {
    let workspace = tempfile::tempdir().unwrap();
    let polls = Rc::new(Cell::new(0));
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ServeElsewhereWhile(
            Rc::new(Cell::new(true)),
            Rc::clone(&polls),
        )))),
        ..planned_server(workspace.path(), json!({ "port": 4999 }), SERVING)
    };
    let (host, o) = orchestrator(
        host,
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
        let start = o
            .start_continuous_task(serve, 0, js_handle(&host, "serve"))
            .await
            .unwrap();
        assert!(matches!(start, super::super::StartOutcome::Shared));
        logged_message(&host, WAITING_ELSEWHERE).await;
        o.kill_continuous_task(serve, None).await;
        let exit = o.continuous_task_exit_handled(serve);
        tokio::time::timeout(Duration::from_secs(5), exit)
            .await
            .expect("its detach was never handled");
        // Its rows are no longer read
        let read = polls.get();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(polls.get(), read);
    });
}

#[test]
fn a_server_holds_its_row_until_it_stops() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rows.db");
    let open = || {
        RunningTasksService::new(&External::new(Arc::new(Mutex::new(
            initialize_db(&path).unwrap(),
        ))))
        .unwrap()
    };
    let elsewhere = open();
    let id = "serve-ready-on-start".to_string();
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(RefCell::new(open())))),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[(&id, NONE), ("app", &["~serve-ready-on-start"])],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.run_loops(1, 1).await.unwrap();
        assert_eq!(
            elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
            std::slice::from_ref(&id)
        );
        assert_eq!(
            elsewhere.get_task_readiness(id.clone()).unwrap(),
            Some(TaskReadiness::Ready)
        );
        o.request_stop();
        o.cleanup().await.unwrap();
        let runs: Vec<_> = o.continuous.runs();
        futures::future::join_all(runs).await;
    });
    assert_eq!(
        elsewhere.get_running_tasks(vec![id.clone()]).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(elsewhere.get_task_readiness(id).unwrap(), None);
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

/// Pending for as many reads as it holds, then ready
struct ReadyAfter(Cell<usize>);

impl RunningTasks for ReadyAfter {
    fn running(&self, _: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(vec![])
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        let left = self.0.get();
        self.0.set(left.saturating_sub(1));
        Ok(Some(if left == 0 {
            TaskReadiness::Ready
        } else {
            TaskReadiness::Pending
        }))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

#[test]
fn a_task_waiting_on_a_server_elsewhere_leaves_its_slot_to_others() {
    let schema: JsValue = serde_json::from_str(r#"{ "properties": {} }"#).unwrap();
    let json = json!({
        "overrides": {}, "configuration": "", "options": { "port": 4400 },
        "readyWhen": { "port": "{options.port}", "timeout": 5000 }, "runCommands": false,
        "schema": 0, "projectRoot": "", "projectName": "app", "relativeCwd": "",
    });
    let producer = ProducerReadyWhen {
        has_config: true,
        inputs: parse_inputs(&json.to_string(), &[Some(Arc::new(schema))]).map(Arc::new),
        error: None,
    };
    let host = FakeHost {
        running_tasks: RefCell::new(Some(Box::new(ReadyAfter(Cell::new(3))))),
        ready_producers: HashMap::from([("a".to_string(), vec!["app:serve".to_string()])]),
        probed_producers: HashMap::from([("a".to_string(), vec!["app:serve".to_string()])]),
        producer_ready_whens: HashMap::from([("app:serve".to_string(), producer)]),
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
    let log = host.log.borrow();
    let started = |id: &str| {
        log.iter()
            .position(|l| *l == format!("startTasks {id}"))
            .unwrap_or_else(|| panic!("{id} never started: {log:#?}"))
    };
    // With one slot, `a` would have held it while it polled
    assert!(started("b") < started("a"), "{log:#?}");
    let results = post_run_results(&host);
    assert_eq!(results["a"].0["status"], "success");
    assert_eq!(results["b"].0["status"], "success");
}
