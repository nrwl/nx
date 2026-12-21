//! A server's `readyWhen`: its options, and the env its check reads

use super::*;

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
fn parses_the_ready_when_inputs_js_sends() {
    // The payload `TaskReads::ready_when_inputs` builds
    let json = include_str!("../../fixtures/ready-when-inputs.json");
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
        matches!(&start, crate::native::tasks::orchestrator::StartOutcome::Noop(output) if output.contains(&enoent)),
        "{:#?}",
        host.log.borrow()
    );
}
