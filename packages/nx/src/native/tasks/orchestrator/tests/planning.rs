//! Run-commands plans, and the forks Rust plans

use super::*;

#[test]
fn rust_plans_the_run_commands_tasks_it_reads_exactly_and_fails_the_rest() {
    let workspace = tempfile::tempdir().unwrap();
    let input = |unparsed: &str| {
        format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": {unparsed} }},
                 "options": {{ "command": "echo $NX_TASK_TARGET_PROJECT {{args.x}}" }} }}"#
        )
    };
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([
            ("b".to_string(), input(r#"["--x=1"]"#)),
            // yargs reads this key off a JS object
            ("c".to_string(), input(r#"["--constructor"]"#)),
        ]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE), ("c", NONE)],
        1,
        false,
    );
    let log = host.log.take();
    assert!(
        started(&log, "b") < position(&log, "postRunSteps b"),
        "{log:#?}"
    );
    let results = post_run_results(&host);
    let (failed, _) = &results["c"];
    assert_eq!(failed["status"], "failure");
    let output = failed["terminalOutput"].as_str().unwrap();
    assert!(
        output.contains(&cannot_run_message(
            "c",
            "JS looks 'constructor' up on objects' prototypes"
        )),
        "{output:?}"
    );
    let (result, _) = &results["b"];
    assert_eq!(result["status"], "success");
    assert!(
        result["terminalOutput"]
            .as_str()
            .unwrap()
            .ends_with("echo $NX_TASK_TARGET_PROJECT 1\r\n\r\nb 1\n"),
        "{result}"
    );
}

#[test]
fn rust_plans_a_run_commands_task_it_dispatches_without_a_plan() {
    // Whatever the command runner
    for process_env in [vars(&[]), vars(&[("NX_NATIVE_COMMAND_RUNNER", "false")])] {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env,
            run_commands_options: HashMap::from([(
                "a".to_string(),
                r#"{ "overrides": {}, "options": { "command": "echo a" } }"#.to_string(),
            )]),
            ..Default::default()
        };
        let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        let log = host.log.take();
        position(&log, "startTasks a");
        let (result, _) = &post_run_results(&host)["a"];
        assert_eq!(result["status"], "success");
    }
}

#[test]
fn rust_runs_a_run_commands_task_with_no_commands() {
    let workspace = tempfile::tempdir().unwrap();
    let options = |o: &str| format!(r#"{{ "overrides": {{}}, "options": {o} }}"#);
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        run_commands_options: HashMap::from([
            ("a".to_string(), options(r#"{ "commands": [] }"#)),
            // Its env, with the file it cannot read, is never built
            (
                "b".to_string(),
                options(
                    r#"{ "commands": [], "parallel": true, "readyWhen": ["up"],
                         "envFile": "missing.env" }"#,
                ),
            ),
        ]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        2,
        false,
    );
    host.log.take();
    let results = post_run_results(&host);
    for id in ["a", "b"] {
        let result = &results[id].0;
        assert_eq!(
            (&result["code"], &result["terminalOutput"]),
            (&json!(0), &json!("")),
            "{result}"
        );
    }
}

#[test]
fn a_noop_task_starts_and_prints_nothing() {
    let run = |id: &str| {
        let host = run_on(
            FakeHost::default(),
            Arc::default(),
            true,
            false,
            &[(id, NONE)],
            1,
            false,
        );
        host.log.take();
        host
    };
    let host = run("noop");
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
    let [post_run] = host.post_runs.take().try_into().unwrap();
    assert_eq!(exited(&post_run), Value::Null);
    let result = &post_run["results"][0];
    assert_eq!(
        (&result["code"], &result["terminalOutput"]),
        (&json!(0), &json!(""))
    );
    // Its exit stops the run, as a server's does
    let host = run("serve-noop");
    assert_eq!(kept(&host, "serve-noop").as_deref(), Some(""));
    assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
}

#[test]
fn a_fork_gets_a_pty_where_forks_on_pseudo_terminal_gives_one() {
    let pty = |c: &mut OrchestratorConfig| c.pty_supported = true;
    let initiated = |c: &mut OrchestratorConfig| {
        c.pty_supported = true;
        c.initiating_project = Some("streamed".into());
    };
    let tui = |c: &mut OrchestratorConfig| {
        c.pty_supported = true;
        c.tui_enabled = true;
    };
    let logged = Some("run streamed:t --a".to_string());
    // `disablePseudoTerminal` without an initiating project
    let (plan, printed) = planned_fork("streamed", &[], pty);
    assert!(!plan.pty && plan.stream_output && plan.command_label.is_none());
    assert_eq!(printed, logged);
    let (plan, printed) = planned_fork("streamed", &[], initiated);
    assert!(plan.pty);
    assert_eq!(plan.command_label.as_deref(), Some("nx run streamed:t --a"));
    assert_eq!(printed, None);
    // Prefixed lines need pipes
    let (plan, printed) = planned_fork("streamed", &[("NX_PREFIX_OUTPUT", "true")], initiated);
    assert!(!plan.pty);
    assert_eq!(plan.prefix.as_deref(), Some("streamed"));
    assert_eq!(printed, logged);
    // The TUI shows every task on a pty, and streams none
    let (plan, printed) = planned_fork("a", &[("NX_PREFIX_OUTPUT", "true")], tui);
    assert!(plan.pty && !plan.stream_output && plan.prefix.is_none());
    assert_eq!(plan.command_label.as_deref(), Some("nx run a:t --a"));
    assert_eq!(printed, None);
    let (plan, printed) = planned_fork("a", &[], |c| c.tui_enabled = true);
    assert!(!plan.pty && plan.command_label.is_none() && printed.is_none());
    let (plan, printed) = planned_fork("a", &[], initiated);
    assert!(!plan.pty && plan.command_label.is_none() && printed.is_none());
    // A continuous dependency of a run-one stays off the terminal; the task
    // asked for does not
    let server = "serve-streamed-here";
    let (plan, _) = planned_fork(server, &[], initiated);
    assert!(!plan.pty);
    let (plan, _) = planned_fork(server, &[], |c| {
        initiated(c);
        c.initiating_tasks = [server.to_string()].into();
    });
    assert!(plan.pty);
}

#[test]
fn prints_the_command_as_get_printable_command_args_for_task_does() {
    let task = |target: &str, configuration: Option<&str>| Task {
        id: String::new(),
        target: TaskTarget {
            project: "p".into(),
            target: target.into(),
            configuration: configuration.map(Into::into),
        },
        project_root: None,
        continuous: Some(false),
        parallelism: Some(true),
        cache: false,
        outputs: vec![],
        ..Default::default()
    };
    let json = r#"{"overrides":{"__overrides_unparsed__":["--a=1","b c"]}}"#;
    assert_eq!(
        super::super::printable_command(&task("a:b", Some("prod")), json).as_deref(),
        Some(r#"run p:"a:b":prod --a=1 b c"#)
    );
    assert_eq!(
        super::super::printable_command(&task("t", Some("")), json).as_deref(),
        Some("run p:t --a=1 b c")
    );
    // JS spreads what it finds, or throws
    for (unparsed, printed) in [
        (r#""""#, "run p:t"),
        (r#""ab""#, "run p:t a b"),
        (
            r#"[1, null, true, [2, null], {}]"#,
            "run p:t 1  true 2, [object Object]",
        ),
    ] {
        let json = format!(r#"{{"overrides":{{"__overrides_unparsed__":{unparsed}}}}}"#);
        assert_eq!(
            super::super::printable_command(&task("t", None), &json).as_deref(),
            Some(printed),
            "{json}"
        );
    }
    for json in [
        r#"{"overrides":{}}"#,
        r#"{"overrides":{"__overrides_unparsed__":1}}"#,
    ] {
        assert_eq!(
            super::super::printable_command(&task("t", None), json),
            None,
            "{json}"
        );
    }
    test_colors::on();
    let logged = super::super::launcher::logged_command("run p:t --a", true);
    assert_eq!(test_colors::strip(&logged), "\n> nx run p:t --a\n\n");
    assert!(logged.contains("\x1b[2m"), "{logged:?}");
    assert_eq!(
        super::super::launcher::logged_command("run p:t --a", false),
        "\n> nx run p:t --a\n\n"
    );
}

#[test]
fn rust_warns_of_run_commands_warnings_as_logger_warn_does() {
    let warning = |id: &str| {
        format!(
            "Option \"obj\" was not forwarded to the command for {id} because its value is an object or array. Use \"args\" to pass extra values to the command."
        )
    };
    let options = r#"{ "overrides": { "__overrides_unparsed__": [] }, "options": { "command": "echo hi", "obj": { "x": 1 } } }"#;
    for id in ["streamed", "quiet", "serve-streamed-here"] {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin")]),
            run_commands_options: HashMap::from([(id.to_string(), options.to_string())]),
            ..Default::default()
        };
        let (host, warned) =
            warned(|| run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false));
        let calls: Vec<(String, Value)> = host.calls.borrow().clone();
        let printed: Vec<Value> = calls
            .iter()
            // Under load the run may end and stop the server before `echo` exits
            .filter(|(_, p)| {
                !p["chunk"]
                    .as_str()
                    .is_some_and(|c| c.starts_with("Warning: command"))
            })
            .filter(|(k, p)| k == "log" || (k == "writeTaskOutput" && p["chunk"] != "hi\n"))
            .map(|(_, p)| p.get("chunk").cloned().unwrap_or_else(|| p.clone()))
            .collect();
        let want = match id {
            "quiet" => vec![],
            _ => vec![
                json!(format!("\n> nx run {id}:t\n\n")),
                json!("> echo hi\r\n\r\n"),
            ],
        };
        assert_eq!(printed, want, "{id}");
        assert_eq!(warned, [warning(id)], "{id}");
    }
}

#[test]
fn a_run_commands_task_fails_with_what_js_throws() {
    let ready_when = "ERROR: Bad executor config for run-commands - \"readyWhen\" can only be used when \"parallel=true\".";
    let schema = "Property 'parallel' does not match the schema. 'yes' should be a 'boolean'.";
    let cases = [
        // `runCommands` throws after the command and `normalizeOptions`' warning
        (
            r#"{ "commands": ["a"], "readyWhen": "up", "parallel": false, "obj": {} }"#,
            ready_when,
            ready_when.to_string(),
        ),
        // A `SchemaError` has no stack, and comes before the command
        (
            r#"{ "command": "echo", "parallel": "yes" }"#,
            schema,
            schema.to_string(),
        ),
    ];
    for (options, message, output) in cases {
        for id in ["streamed", "quiet", "serve-streamed-here"] {
            let workspace = tempfile::tempdir().unwrap();
            let input = format!(
                r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {options} }}"#
            );
            let host = FakeHost {
                workspace: Some(workspace.path().into()),
                process_env: vars(&[("PATH", "/usr/bin:/bin")]),
                run_commands_options: HashMap::from([(id.to_string(), input)]),
                ..Default::default()
            };
            let (host, warned) =
                warned(|| run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false));
            let calls: Vec<(String, Value)> = host.calls.borrow().clone();
            let printed: Vec<Value> = calls
                .iter()
                .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
                .map(|(_, p)| p.get("chunk").cloned().unwrap_or_else(|| p.clone()))
                .collect();
            let mut want = vec![];
            if message == ready_when {
                if id != "quiet" {
                    want.push(json!(format!("\n> nx run {id}:t\n\n")));
                }
                let warning = format!(
                    "Option \"obj\" was not forwarded to the command for {id} because its value is an object or array. Use \"args\" to pass extra values to the command."
                );
                assert_eq!(warned, [warning], "{id}");
            }
            want.push(json!({ "message": message, "error": true }));
            assert_eq!(printed, want, "{id}");
            assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
            if id == "serve-streamed-here" {
                assert_eq!(kept(&host, id).as_deref(), Some(output.as_str()));
            } else {
                // As a noop's, its exit prints nothing
                let [post_run] = host.post_runs.take().try_into().unwrap();
                assert_eq!(exited(&post_run), Value::Null, "{id}");
                let result = &post_run["results"][0];
                assert_eq!(
                    (&result["code"], &result["terminalOutput"]),
                    (&json!(1), &json!(output)),
                    "{id}"
                );
            }
        }
    }
}

#[test]
fn a_run_commands_task_reports_a_missing_env_file_as_its_run_does() {
    for parallel in [false, true] {
        for id in ["streamed", "quiet", "serve-streamed-here"] {
            let workspace = tempfile::tempdir().unwrap();
            let missing = workspace.path().join("missing.env");
            let options = json!({
                "overrides": { "__overrides_unparsed__": [] },
                "options": { "commands": ["echo a", "echo b"], "parallel": parallel, "envFile": missing }
            });
            let host = FakeHost {
                workspace: Some(workspace.path().into()),
                process_env: vars(&[("PATH", "/usr/bin:/bin")]),
                run_commands_options: HashMap::from([(id.to_string(), options.to_string())]),
                ..Default::default()
            };
            let host = run_on(host, Arc::default(), false, false, &[(id, NONE)], 1, false);
            let calls: Vec<(String, Value)> = host.calls.borrow().clone();
            let message = format!(
                "Cannot open {}: {}",
                missing.display(),
                std::fs::read(&missing).unwrap_err()
            );
            let mut want = vec![];
            if id != "quiet" {
                want.push(json!({ "chunk": format!("\n> nx run {id}:t\n\n"), "stderr": false }));
            }
            // Parallel commands build it in `runCommands`' `try`, serial ones in their run
            let (output, printed) = if parallel {
                let thrown = format!("ERROR: Something went wrong in run-commands - {message}");
                want.push(json!({ "message": thrown, "error": true }));
                (thrown, false)
            } else {
                if id != "quiet" {
                    want.push(json!({ "chunk": message, "stderr": true }));
                }
                (message.clone(), true)
            };
            let printed_calls: Vec<Value> = calls
                .iter()
                .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
                .map(|(_, p)| p.clone())
                .collect();
            assert_eq!(printed_calls, want, "{id} {parallel}");
            if id == "serve-streamed-here" {
                assert_eq!(kept(&host, id).as_deref(), Some(output.as_str()));
                // It streams, so its output is already on screen
                assert!(calls_of(&host, "printTaskTerminalOutput").is_empty());
            } else {
                let [post_run] = host.post_runs.take().try_into().unwrap();
                // A streamed task's output is already on screen
                let want = if printed && id != "streamed" {
                    json!(id)
                } else {
                    Value::Null
                };
                assert_eq!(exited(&post_run), want, "{id} {parallel}");
                let result = &post_run["results"][0];
                assert_eq!(
                    (&result["code"], &result["terminalOutput"]),
                    (&json!(1), &json!(output)),
                    "{id} {parallel}"
                );
            }
        }
    }
}

#[test]
fn a_missing_env_file_keeps_the_warnings_and_prefix_of_its_run() {
    let printed = |parallel: bool, env: &[(&str, &str)]| {
        let workspace = tempfile::tempdir().unwrap();
        let missing = workspace.path().join("missing.env");
        let options = json!({
            "overrides": { "__overrides_unparsed__": [] },
            "options": {
                "commands": ["echo a", "echo b"], "parallel": parallel,
                "envFile": missing, "obj": {}
            }
        });
        let mut process_env = vec![("PATH", "/usr/bin:/bin")];
        process_env.extend(env);
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&process_env),
            run_commands_options: HashMap::from([("streamed".into(), options.to_string())]),
            ..Default::default()
        };
        let host = run_on(
            host,
            Arc::default(),
            false,
            false,
            &[("streamed", NONE)],
            1,
            false,
        );
        let message = format!(
            "Cannot open {}: {}",
            missing.display(),
            std::fs::read(&missing).unwrap_err()
        );
        let calls: Vec<Value> = host
            .calls
            .borrow()
            .iter()
            .filter(|(k, _)| k == "log" || k == "writeTaskOutput")
            .map(|(_, p)| p.clone())
            .collect();
        (calls, message)
    };
    // `runCommands` warns before its `try` builds the env
    let ((calls, message), warned) = warned(|| printed(true, &[]));
    assert!(warned.iter().any(|m| m.contains("obj")), "{warned:?}");
    let thrown = calls
        .iter()
        .any(|c| c["message"].as_str().is_some_and(|m| m.ends_with(&message)));
    assert!(thrown, "{calls:#?}");
    // `SeriallyRunningTasks` writes it through its prefixer
    let (calls, message) = printed(false, &[("NX_PREFIX_OUTPUT", "true")]);
    assert!(
        calls.contains(&json!({ "chunk": format!("streamed: {message}\n"), "stderr": false })),
        "{calls:#?}"
    );
}

#[test]
fn run_commands_throws_an_env_error_only_where_its_try_builds_the_env() {
    let (_, o) = configured(|c| c.pty_supported = true);
    let serve = o.task_idx("serve").unwrap();
    let thrown = |commands: usize, parallel: bool, is_last_task: bool| {
        let plan = TaskPlan::Commands(super::super::command_planning::CommandsPlan {
            commands: vec!["true".into(); commands],
            headers: vec![String::new(); commands],
            cwd: String::new(),
            env: HashMap::new(),
            stream_output: false,
            parallel,
            tty: None,
            styles: Vec::new(),
            ready_when: Vec::new(),
            prefix: None,
            warnings: Vec::new(),
            env_error: Some("E".into()),
        });
        matches!(
            o.launcher.throw_env_error(serve, plan, is_last_task),
            TaskPlan::Thrown { .. }
        )
    };
    // A lone pty command
    assert!(thrown(1, false, true));
    assert!(!thrown(2, false, true));
    assert!(!thrown(1, false, false));
    // Parallel commands
    assert!(thrown(2, true, true));
    assert!(thrown(1, true, false));
}

#[test]
fn a_verbose_run_logs_the_env_error_before_run_commands_wraps_it() {
    let workspace = tempfile::tempdir().unwrap();
    let missing = workspace.path().join("missing.env");
    let options = json!({
        "overrides": { "__overrides_unparsed__": [] },
        "options": { "commands": ["echo a", "echo b"], "envFile": missing }
    });
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin"), ("NX_VERBOSE_LOGGING", "true")]),
        run_commands_options: HashMap::from([("quiet".to_string(), options.to_string())]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("quiet", NONE)],
        1,
        false,
    );
    let message = format!(
        "Cannot open {}: {}",
        missing.display(),
        std::fs::read(&missing).unwrap_err()
    );
    assert_eq!(
        calls_of(&host, "log"),
        [
            json!({ "message": message, "error": true }),
            json!({
                "message": format!("ERROR: Something went wrong in run-commands - {message}"),
                "error": true
            }),
        ]
    );
}

#[test]
fn a_streamed_run_commands_task_logs_its_command_after_start_tasks() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([(
            "streamed".to_string(),
            r#"{ "overrides": { "__overrides_unparsed__": ["--x"] }, "options": { "command": "echo hi" } }"#
                .to_string(),
        )]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        false,
        false,
        &[("streamed", NONE)],
        1,
        false,
    );
    let calls: Vec<(String, Value)> = host.calls.borrow().clone();
    let started = calls.iter().position(|(k, _)| k == "startTasks").unwrap();
    let written: Vec<(usize, &Value)> = calls
        .iter()
        .enumerate()
        .filter(|(_, (k, _))| k == "writeTaskOutput")
        .map(|(i, (_, payload))| (i, payload))
        .collect();
    assert!(written[0].0 > started, "{calls:#?}");
    assert_eq!(
        written
            .iter()
            .map(|(_, w)| w["chunk"].clone())
            .collect::<Vec<_>>(),
        [
            json!("\n> nx run streamed:t --x\n\n"),
            // run-commands' own header, and the args it forwards
            json!("> echo hi --x\r\n\r\n"),
            json!("hi --x\n"),
        ]
    );
    assert_eq!(post_run_results(&host)["streamed"].0["status"], "success");
}

#[test]
fn plans_tasks_under_a_tui_js_holds_and_drops_what_its_panes_would_get() {
    let workspace = tempfile::tempdir().unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("PATH", "/usr/bin:/bin")]),
        run_commands_options: HashMap::from([(
            "a".to_string(),
            r#"{ "overrides": { "__overrides_unparsed__": [] }, "options": { "command": "echo a", "obj": { "x": 1 } } }"#
                .to_string(),
        )]),
        ..Default::default()
    };
    // No `AppLifeCycle` came with the TUI. JS's pane calls then reach no life
    // cycle that takes them
    let (host, o) = orchestrator_with(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE)],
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
    // Its warning went to the TUI's pane in JS
    assert_eq!(calls_of(&host, "log"), Vec::<Value>::new());
    let [post_run] = host.post_runs.take().try_into().unwrap();
    let result = &post_run["results"][0];
    assert_eq!(
        (&result["code"], &result["terminalOutput"]),
        (&json!(0), &json!("> echo a\r\n\r\na\n"))
    );
}

#[test]
fn a_fork_rust_cannot_plan_fails_with_why() {
    let cannot = |reason: &str| cannot_run_message("a", reason);
    let cases = [
        (
            Some(r#"{"target":"x"}"#),
            vec!["forkJson"],
            "forkJson failed".to_string(),
        ),
        (
            None,
            vec![],
            cannot("JSON cannot carry its overrides to a forked process"),
        ),
    ];
    for (message, failing_calls, why) in cases {
        let executor = Some("@nx/fake:exec".to_string());
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            executor_names: HashMap::from([("a".into(), executor)]),
            fork_messages: message
                .map(|m| HashMap::from([("a".into(), m.into())]))
                .unwrap_or_default(),
            failing_calls,
            ..Default::default()
        };
        let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
        host.log.take();
        let (result, _) = &post_run_results(&host)["a"];
        assert_eq!(result["status"], "failure", "{why}");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(output.contains(&why), "{output:?}");
    }
}

#[test]
fn a_server_whose_ready_when_rust_cannot_read_fails_with_why() {
    let reason = "Rust cannot read what its readyWhen reads exactly";
    let cannot_run = cannot_run_message("serve", reason);
    let executor_error = "Unable to resolve @nx/gone:serve.".to_string();
    for (running_tasks, batch_info, printed) in [
        (false, Ok((false, false)), &cannot_run),
        (true, Ok((false, false)), &cannot_run),
        // `getReadyWhenInputs` throws as it reads the executor's schema
        (false, Err(executor_error.clone()), &executor_error),
        (true, Err(executor_error.clone()), &executor_error),
    ] {
        let running_tasks = running_tasks
            .then(|| Box::new(ServeElsewhere(TaskReadiness::Ready)) as Box<dyn RunningTasksTable>);
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            running_tasks: RefCell::new(running_tasks),
            ..planned_server(workspace.path(), json!({ "port": 0 }), SERVING)
        };
        let (host, o) = orchestrator_with(
            host,
            Arc::default(),
            false,
            false,
            &[("serve", NONE), ("slowest", &["~serve"])],
            1,
            false,
            |_, statics| {
                statics[ix(0)].ready_when = None;
                statics[ix(0)].batch_info = batch_info;
            },
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 1).await.unwrap();
            o.request_stop();
            o.cleanup().await.unwrap();
        });
        let [output] = calls_of(&host, "printTaskTerminalOutput")
            .try_into()
            .unwrap();
        assert_eq!(&output["terminalOutput"], printed);
        // Its waiter is skipped, which no lifecycle call reports
        let log = host.log.borrow().clone();
        assert!(!log.iter().any(|l| l.ends_with(" slowest")), "{log:#?}");
        let slowest = o.task_idx("slowest").unwrap();
        assert!(
            matches!(o.runs.status(slowest), Some(TaskStatus::Skipped)),
            "{:?}",
            o.runs.status(slowest)
        );
    }
}

#[test]
fn a_run_commands_task_forks_when_it_may_not_run_directly() {
    let host = FakeHost {
        process_env: vars(&[
            ("PATH", "/usr/bin:/bin"),
            ("NX_RUN_COMMANDS_DIRECTLY", "false"),
        ]),
        executor_names: HashMap::from([("a".into(), Some("nx:run-commands".into()))]),
        fork_messages: HashMap::from([("a".into(), fork_message("a"))]),
        fork_argv: fork_argv(&["a"]),
        ..Default::default()
    };
    let host = run_on(host, Arc::default(), false, false, &[("a", NONE)], 1, false);
    let result = &post_run_results(&host)["a"].0;
    assert_eq!(result["code"], 3);
    assert!(
        result["terminalOutput"]
            .as_str()
            .unwrap()
            .contains("out\r\n\n"),
        "{result}"
    );
}

#[test]
fn rust_plans_forks_with_the_task_graph_it_asks_for_once() {
    let workspace = tempfile::tempdir().unwrap();
    let script = r#"
        read -r line <&3
        [ "$line" = '{"target":"x","taskGraph":{"g":1}}' ] || exit 9
        [ "$NX_FORKED_TASK_EXECUTOR" = true ] || exit 8
        echo "forked $NX_TASK_TARGET_PROJECT"
    "#;
    let message = r#"{"target":"x"}"#.to_string();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        fork_messages: HashMap::from([("a".into(), message.clone()), ("b".into(), message)]),
        fork_argv: ["/bin/sh", "-c", script].map(String::from).to_vec(),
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
    let log = host.log.take();
    assert_eq!(
        log.iter().filter(|l| l.starts_with("forkJson")).count(),
        1,
        "{log:#?}"
    );
    let results = post_run_results(&host);
    for id in ["a", "b"] {
        let (result, _) = &results[id];
        assert_eq!(result["status"], "success", "{result}");
        assert_eq!(
            result["terminalOutput"],
            format!("forked {id}\n"),
            "{log:#?} {results:#?}"
        );
    }
}
