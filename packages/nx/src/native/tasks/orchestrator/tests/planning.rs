//! Hashing in Rust, run-commands plans, legacy forks and task envs

use super::*;

#[test]
fn tasks_without_a_custom_hasher_hash_in_rust() {
    let cache = Arc::new(FakeCache::default());
    let hashing = Arc::new(FakeHashing::default());
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env"), "ROOT=r").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "C=$A").unwrap();
    let host = FakeHost {
        hashing: Some(Arc::clone(&hashing)),
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("A", "1"), ("ROOT", "r"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("unhashed", NONE), ("custom", NONE)],
        2,
        false,
    );
    let log = host.log.borrow();
    assert!(!log.iter().any(|call| call.starts_with("taskEnvs")));
    position(&log, "setTaskHashes unhashed");
    position(&log, "hashTasks custom");

    // `createHashDetails`: the command hash folds into the planned hash
    let value = crate::native::hasher::hash_array(vec![
        Some("p-unhashed".to_string()),
        Some("cmd-unhashed".to_string()),
    ]);
    assert_eq!(
        *host.set_hashes.borrow(),
        [json!({
            "taskId": "unhashed",
            "value": value,
            "command": "cmd-unhashed",
            "details": { "node": "v" },
        })]
    );
    // As JS's `recordTaskDetails` did, for what Rust hashed
    let (project, target) = ("unhashed".to_string(), "t".to_string());
    assert_eq!(
        *hashing.details.lock().unwrap(),
        [(value.clone(), project, target)]
    );
    // The root `.env` is unloaded, then loaded again as one of the task's
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[
            ("A", "1"),
            ("C", "1"),
            ("ROOT", "r"),
            ("NX_LOAD_DOT_ENV_FILES", "true")
        ])
    );
    let mut puts = cache.puts.lock().unwrap().clone();
    puts.sort();
    let mut expected = vec!["js-custom".to_string(), value];
    expected.sort();
    assert_eq!(puts, expected);
}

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

#[test]
fn a_task_whose_dotenv_vault_rust_cannot_decrypt_fails_before_it_starts() {
    for id in ["a", "fork"] {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join(".env"), "A=1").unwrap();
        std::fs::write(workspace.path().join(".env.vault"), "").unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            process_env: vars(&[("PATH", "/usr/bin:/bin"), ("DOTENV_KEY", "k")]),
            ..Default::default()
        };
        let (host, o) = orchestrator_with(
            host,
            Arc::default(),
            false,
            false,
            &[(id, NONE)],
            1,
            false,
            |config, _| config.notify_task_pids = true,
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let log = host.log.borrow().clone();
        assert!(
            !log.iter().any(|l| l.starts_with("taskProcessStarted")),
            "{log:#?}"
        );
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains("does not decrypt dotenv vaults"),
            "{output:?}"
        );
    }
}

#[test]
fn a_task_whose_input_rust_cannot_read_fails_with_why() {
    let unparsed = r#"{"run":1,"overrides":{"__overrides_unparsed__":5}}"#;
    type Set = fn(&mut TaskStatic, &str);
    let cases: [(&str, Set, &str); 3] = [
        (
            "a",
            |s, _| s.run_commands_options = None,
            "JSON cannot carry its overrides",
        ),
        (
            "a",
            |s, _| s.run_commands_options = Some(r#"{ "overrides": {}, "options": 5 }"#.into()),
            "JS spreads options that are not an object",
        ),
        // The overrides it prints
        (
            "fork-streamed",
            |s, m| s.fork_message = Some(m.into()),
            super::super::launcher::UNPARSED_NOT_SPREAD,
        ),
    ];
    for (id, set, reason) in cases {
        let workspace = tempfile::tempdir().unwrap();
        let host = FakeHost {
            workspace: Some(workspace.path().into()),
            ..Default::default()
        };
        let (host, o) = orchestrator_with(
            host,
            Arc::default(),
            false,
            false,
            &[(id, NONE)],
            1,
            false,
            |_, statics| set(&mut statics[ix(0)], unparsed),
        );
        block_on(async {
            o.init().await.unwrap();
            o.run_loops(1, 0).await.unwrap();
        });
        let (result, _) = &post_run_results(&host)[id];
        assert_eq!(result["status"], "failure", "{id}");
        let output = result["terminalOutput"].as_str().unwrap();
        assert!(
            output.contains(&cannot_run_message(id, reason)),
            "{output:?}"
        );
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
            .then(|| Box::new(ServeElsewhere(TaskReadiness::Ready)) as Box<dyn RunningTasks>);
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

#[test]
fn an_atomized_task_loads_its_target_groups_env_files() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "GROUP=g").unwrap();
    std::fs::write(workspace.path().join(".env.t"), "OWN=t").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let hashing = host.hashing.clone().unwrap();
    run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    assert_eq!(
        hashing.envs.lock().unwrap()["unhashed"],
        vars(&[("GROUP", "g"), ("NX_LOAD_DOT_ENV_FILES", "true")])
    );
}

#[test]
fn a_task_whose_env_never_settles_fails() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.t"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        ..Default::default()
    };
    let host = run_on(
        host,
        Arc::default(),
        true,
        false,
        &[("app", NONE)],
        1,
        false,
    );
    // As `handleDiscreteWorkerFailure` fails a task whose `processTask` threw
    let (result, _) = &post_run_results(&host)["app"];
    assert_eq!(result["status"], "failure");
    assert_eq!(
        result["terminalOutput"],
        "Expanding AMP from its dotenv files never ends"
    );
}

#[test]
fn a_task_whose_env_never_settles_is_never_scheduled() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        env_owner_targets: HashMap::from([(
            "b".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        false,
        false,
        &[("a", NONE), ("b", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        // As the continuous loop does, before any hash
        o.processor.process_tasks(&[ix(0), ix(1)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Expanding AMP from its dotenv files never ends"
        );
    });
    // JS's `processTask` would expand it forever
    assert_eq!(*host.log.borrow(), ["init ", "scheduleTasks a"]);
}

#[test]
fn processing_hashes_a_task_with_no_hash_then_schedules_it() {
    for failing in [false, true] {
        let host = FakeHost {
            failing_calls: if failing { vec!["hashTasks"] } else { vec![] },
            ..Default::default()
        };
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("custom-a", NONE), ("b", NONE)],
            1,
            false,
        );
        block_on(async {
            o.init().await.unwrap();
            o.processor.process_tasks(&[ix(0), ix(1)]);
            let a = o.processor.processed(ix(0)).await;
            o.processor.processed(ix(1)).await.unwrap();
            if failing {
                assert!(a.unwrap_err().to_string().contains("hashTasks"));
            } else {
                a.unwrap();
                assert_eq!(o.hash(ix(0)).as_deref(), Some("js-custom-a"));
            }
        });
        // `scheduleTask` hears only what processed, after its hash
        let want: &[&str] = if failing {
            &["init ", "hashTasks custom-a", "scheduleTasks b"]
        } else {
            &[
                "init ",
                "hashTasks custom-a",
                "scheduleTasks custom-a",
                "scheduleTasks b",
            ]
        };
        assert_eq!(*host.log.borrow(), want, "{failing}");
    }
}

#[test]
fn a_task_that_fails_to_hash_or_schedule_fails_only_itself() {
    let (host, o) = orchestrator(
        FakeHost::default(),
        Arc::default(),
        false,
        false,
        &[
            ("custom-ok", NONE),
            ("custom-bad", NONE),
            ("schedule-bad", NONE),
            ("b", NONE),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.process_tasks(&[ix(0), ix(1), ix(2), ix(3)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(o.hash(ix(0)).as_deref(), Some("js-custom-ok"));
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Hashing custom-bad failed"
        );
        assert_eq!(
            o.processor.processed(ix(2)).await.unwrap_err().to_string(),
            "Scheduling schedule-bad failed"
        );
        o.processor.processed(ix(3)).await.unwrap();
    });
    // One pass hashes both, with no pass for each task alone
    let log = host.log.borrow();
    position(&log, "hashTasks custom-ok,custom-bad");
    assert!(
        !log.iter()
            .any(|l| l == "hashTasks custom-ok" || l == "hashTasks custom-bad"),
        "{log:#?}"
    );
    assert!(
        !log.iter().any(|l| l == "scheduleTasks custom-bad"),
        "{log:#?}"
    );
}

#[test]
fn a_task_that_fails_to_hash_in_rust_fails_only_itself() {
    let hashing = Arc::new(FakeHashing::default());
    let host = FakeHost {
        hashing: Some(Arc::clone(&hashing)),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed-ok", NONE), ("unhashed-bad", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.process_tasks(&[ix(0), ix(1)]);
        o.processor.processed(ix(0)).await.unwrap();
        assert_eq!(
            o.processor.processed(ix(1)).await.unwrap_err().to_string(),
            "Hashing unhashed-bad failed"
        );
    });
    assert_eq!(
        *hashing.batches.lock().unwrap(),
        [["unhashed-ok", "unhashed-bad"]]
    );
    assert!(
        !host
            .log
            .borrow()
            .iter()
            .any(|l| l == "scheduleTasks unhashed-bad"),
        "{:#?}",
        host.log.borrow()
    );
}

/// A workspace whose `unhashed-bad` task's dotenv expansion never ends
fn host_with_a_task_whose_env_never_settles() -> (tempfile::TempDir, FakeHost) {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join(".env.e2e-ci"), "AMP=$SET").unwrap();
    let host = FakeHost {
        workspace: Some(workspace.path().into()),
        process_env: vars(&[("SET", "$&"), ("NX_LOAD_DOT_ENV_FILES", "true")]),
        hashing: Some(Arc::default()),
        env_owner_targets: HashMap::from([(
            "unhashed-bad".to_string(),
            ("e2e-ci--a".to_string(), Some("e2e-ci".to_string())),
        )]),
        ..Default::default()
    };
    (workspace, host)
}

const ENV_NEVER_SETTLES: &str = "Expanding AMP from its dotenv files never ends";

#[test]
fn a_batch_task_whose_env_never_settles_fails_alone() {
    for do_not_skip_cache in [true, false] {
        let (_workspace, mut host) = host_with_a_task_whose_env_never_settles();
        host.batch_worker = Some(batch_worker(
            r#"read -r line <&3; echo '{"type":2,"results":{"a":{"success":true}}}' >&3; cat <&3 >/dev/null"#,
        ));
        let (host, o) = orchestrator(
            host,
            Arc::default(),
            false,
            false,
            &[("a", NONE), ("unhashed-bad", NONE)],
            1,
            false,
        );
        let results = block_on(async {
            o.init().await.unwrap();
            o.apply_from_cache_or_run_batch(do_not_skip_cache, batch_of(&[0, 1]), 0)
                .await
                .unwrap()
        });
        let status = |id: &str| results.iter().find(|r| r.task_id == id).map(|r| r.status);
        assert_eq!(status("a"), Some(TaskStatus::Success));
        assert_eq!(status("unhashed-bad"), Some(TaskStatus::Failure));
        assert_eq!(
            calls_of(&host, "batchStart"),
            [json!({ "executor": "exec", "count": 1, "command": "run a:t" })]
        );
        assert!(
            calls_of(&host, "printTaskTerminalOutput").contains(&json!({
                "taskId": "unhashed-bad",
                "status": "failure",
                "terminalOutput": ENV_NEVER_SETTLES,
            })),
            "{:#?}",
            calls_of(&host, "printTaskTerminalOutput")
        );
    }
}

#[test]
fn a_batch_task_whose_hash_fails_after_it_ran_fails_and_is_not_cached() {
    let cache = Arc::new(FakeCache::default());
    let host = FakeHost {
        hashing: Some(Arc::default()),
        batch_worker: Some(batch_worker(
            r#"read -r line <&3; echo '{"type":2,"results":{"a":{"success":true,"terminalOutput":"a ran"},"unhashed-late":{"success":true,"terminalOutput":"late ran"}}}' >&3; cat <&3 >/dev/null"#,
        )),
        configure: Some(|c| {
            c.cache_failures = true;
            c.hashing_deferred_task_ids = HashSet::from(["unhashed-late".to_string()]);
        }),
        fork_graph_tasks: vec!["unhashed-late"],
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::clone(&cache),
        true,
        false,
        &[("a", NONE), ("unhashed-late", &["a"])],
        1,
        false,
    );
    let mut batch = batch_of(&[0, 1]);
    batch.dependencies[1] = vec![TaskGraphEdge {
        id: "a".into(),
        wait_for: None,
        inputs: None,
    }];
    batch.roots = vec![ix(0)];
    let results = block_on(async {
        o.init().await.unwrap();
        o.apply_from_cache_or_run_batch(true, batch, 0)
            .await
            .unwrap()
    });
    let late = results
        .iter()
        .find(|r| r.task_id == "unhashed-late")
        .unwrap();
    assert_eq!(late.status, TaskStatus::Failure);
    assert_eq!(
        late.terminal_output.as_deref(),
        Some("late ran\nHashing unhashed-late failed")
    );
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(*cache.puts.lock().unwrap(), ["js-a"]);
}

#[test]
fn a_run_with_a_task_that_fails_to_hash_runs_the_rest() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[
            ("unhashed-ok", NONE),
            ("unhashed-bad", NONE),
            ("after", &["unhashed-bad"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(o.runs.status(ix(1)), Some(TaskStatus::Failure));
    assert_eq!(o.runs.status(ix(2)), Some(TaskStatus::Skipped));
}

#[test]
fn a_task_with_outputs_that_fails_to_hash_fails_alone_under_the_daemon() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        daemon: true,
        ..Default::default()
    };
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        true,
        &[("unhashed-ok", NONE), ("unhashed-bad", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(o.runs.status(ix(1)), Some(TaskStatus::Failure));
}

#[test]
fn a_task_hashed_in_rust_whose_env_never_settles_fails_alone() {
    let (_workspace, host) = host_with_a_task_whose_env_never_settles();
    let (_host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[
            ("unhashed", NONE),
            ("unhashed-bad", NONE),
            ("after", &["unhashed-bad"]),
        ],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), o.run_loops(1, 0))
            .await
            .expect("the run finishes")
            .unwrap();
    });
    assert_eq!(o.runs.status(ix(0)), Some(TaskStatus::Success));
    assert_eq!(o.runs.status(ix(1)), Some(TaskStatus::Failure));
    assert_eq!(o.runs.status(ix(2)), Some(TaskStatus::Skipped));
}

#[test]
fn a_hashed_task_hashes_in_rust_again_only_when_asked_to() {
    let host = FakeHost {
        hashing: Some(Arc::default()),
        ..Default::default()
    };
    let (host, o) = orchestrator(
        host,
        Arc::default(),
        true,
        false,
        &[("unhashed", NONE)],
        1,
        false,
    );
    block_on(async {
        o.init().await.unwrap();
        o.processor.hash_tasks(&[ix(0)], false).await.unwrap();
        o.processor.hash_tasks(&[ix(0)], false).await.unwrap();
        // As after a batch, once its dependencies' outputs are on disk
        o.processor.hash_tasks(&[ix(0)], true).await.unwrap();
    });
    let hashed = host
        .log
        .borrow()
        .iter()
        .filter(|c| c.starts_with("setTaskHashes"))
        .count();
    assert_eq!(hashed, 2);
    assert!(!host.log.borrow().iter().any(|c| c.starts_with("hashTasks")));
}
