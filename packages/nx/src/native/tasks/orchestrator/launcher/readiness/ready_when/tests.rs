use super::*;
use serde_json::json;

const TASK: &str = "app:serve";

#[test]
fn writes_the_timeout_messages_js_does() {
    #[derive(serde::Deserialize)]
    struct Case {
        timeout: u32,
        description: String,
        message: String,
    }
    // `ready-when.spec.ts` writes these from `readinessTimeoutError`
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../fixtures/readiness-timeouts.json")).unwrap();
    for case in cases {
        assert_eq!(
            timeout_message("app:serve", case.timeout, &case.description),
            case.message
        );
    }
}

#[test]
fn a_command_check_s_debug_hides_its_env() {
    let check = ReadyCheck::Command {
        command: "curl".into(),
        env: HashMap::from([("TOKEN".to_string(), "secret".to_string())]),
    };
    assert_eq!(
        format!("{check:?}"),
        r#"Command { command: "curl", env: 1 vars }"#
    );
}

#[test]
fn only_a_signal_check_may_report_a_url() {
    let reports = |value: Value| may_report_ready_url(Some(&config(&value)));
    assert!(reports(json!({ "signal": true })));
    assert!(reports(json!({ "url": null, "signal": true })));
    assert!(!reports(json!({ "port": 1, "signal": true })));
    assert!(!reports(json!({ "logMatches": ["x"] })));
    assert!(!reports(json!({})));
    assert!(!reports(json!(["signal"])));
    assert!(!reports(Value::Null));
    assert!(!may_report_ready_url(None));
}

fn config(value: &Value) -> ReadyWhenConfig {
    ReadyWhen::parse_for(value, "app", "serve")
}

#[test]
fn parses_each_probe_kind() {
    let parse = |value: Value| ReadyWhen::parse(&value).unwrap();
    assert_eq!(
        parse(json!({ "url": "http://localhost:{options.port}", "timeout": 5, "interval": 2 })),
        ReadyWhen::Url {
            url: "http://localhost:{options.port}".into(),
            timeout: Some(5),
            interval: Some(2),
        }
    );
    assert_eq!(
        parse(json!({ "port": 4200.0, "host": "h" })),
        ReadyWhen::Port {
            port: PortValue::Number(4200),
            host: Some("h".into()),
            timeout: None,
            interval: None,
        }
    );
    assert_eq!(
        parse(json!({ "port": "auto", "host": null })),
        ReadyWhen::Port {
            port: PortValue::Text("auto".into()),
            host: None,
            timeout: None,
            interval: None,
        }
    );
    assert_eq!(
        parse(json!({ "command": "check", "interval": 10 })),
        ReadyWhen::Command {
            command: "check".into(),
            timeout: None,
            interval: Some(10),
        }
    );
    assert_eq!(
        parse(json!({ "logMatches": "ready" })),
        ReadyWhen::LogMatches {
            log_matches: vec!["ready".into()],
            timeout: None,
            interval: None,
        }
    );
    assert_eq!(
        parse(json!({ "logMatches": ["a", "b"] })),
        ReadyWhen::LogMatches {
            log_matches: vec!["a".into(), "b".into()],
            timeout: None,
            interval: None,
        }
    );
    // An unresolved spread is ignored, as JS ignores it
    assert_eq!(
        parse(json!({ "...": true, "signal": true, "timeout": 9, "url": null })),
        ReadyWhen::Signal { timeout: Some(9) }
    );
}

#[test]
fn rejects_a_shape_the_project_graph_rejects() {
    for value in [
        json!("ready on"),
        json!(null),
        json!({}),
        json!([]),
        json!({ "...": true }),
        json!({ "url": "http://x", "port": 1 }),
        json!({ "url": 4200 }),
        json!({ "url": "" }),
        json!({ "port": 70000 }),
        json!({ "port": 80.5 }),
        json!({ "port": -1 }),
        json!({ "port": true }),
        json!({ "port": 80, "host": "" }),
        json!({ "port": 80, "host": 1 }),
        json!({ "command": "" }),
        json!({ "logMatches": [] }),
        json!({ "logMatches": ["a", ""] }),
        json!({ "logMatches": [5, "{options.prot}"] }),
        json!({ "port": 80, "timeout": 0 }),
        json!({ "port": 80, "timeout": 2_147_483_648u64 }),
        json!({ "port": 80, "timeout": "5" }),
        json!({ "port": 80, "interval": 1.5 }),
        json!({ "signal": false }),
        json!({ "signal": true, "interval": 10 }),
        json!({ "signal": true, "port": 1 }),
    ] {
        assert_eq!(ReadyWhen::parse(&value), None, "{value}");
    }
    assert_eq!(
        normalize_with(json!({ "port": true }), &data(), &[]),
        Err(InvalidReadyWhen(
            "Target \"serve\" in project \"app\" has an invalid \"readyWhen\".".into()
        ))
    );
}

fn data_with(options: Value) -> ReadyWhenData {
    ReadyWhenData {
        workspace_root: "/workspace".to_string(),
        project_root: "apps/app".to_string(),
        project_name: "app".to_string(),
        options_json: options.to_string(),
        options,
    }
}

fn data() -> ReadyWhenData {
    data_with(json!({
        "port": 4200,
        "host": "dev.local",
        "server": { "port": 0 },
        "hmrPort": "auto",
    }))
}

fn env(vars: &[(&str, &str)]) -> HashMap<String, String> {
    vars.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn normalize_with(
    value: Value,
    data: &ReadyWhenData,
    vars: &[(&str, &str)],
) -> Result<Option<NormalizedReadyWhen>, InvalidReadyWhen> {
    normalize(&config(&value), TASK, data, Ok(&env(vars))).map_err(|e| match e {
        NormalizeError::Invalid(e) => e,
        NormalizeError::Env(e) => panic!("{e}"),
    })
}

#[test]
fn normalizes_with_an_env_that_failed_to_build_until_its_first_read() {
    let data = data();
    let failed = |value: Value| normalize(&config(&value), TASK, &data, Err("ENOENT"));
    let env_error = Err(NormalizeError::Env("ENOENT".into()));
    assert!(matches!(failed(json!({ "port": 3000 })), Ok(Some(_))));
    assert!(matches!(failed(json!({ "port": 0 })), Ok(None)));
    assert!(matches!(
        failed(json!({ "port": 3000, "host": "" })),
        Err(NormalizeError::Invalid(_))
    ));
    assert_eq!(failed(json!({ "command": "true" })), env_error);
    for config in [
        json!({ "url": "http://localhost:{env.PORT}" }),
        json!({ "port": "{env.PORT}" }),
        json!({ "port": 3000, "host": "{env.HOST}" }),
        json!({ "port": 0, "host": "{env.HOST}" }),
        json!({ "logMatches": ["{env.A}"] }),
    ] {
        assert_eq!(failed(config.clone()), env_error, "{config}");
    }
}

fn normalized(config: Value) -> NormalizedReadyWhen {
    normalize_with(config, &data(), &[]).unwrap().unwrap()
}

fn invalid(reason: &str) -> InvalidReadyWhen {
    InvalidReadyWhen(format!(
        "Task \"app:serve\" has an invalid \"readyWhen\": {reason}."
    ))
}

fn check_of(value: Value) -> Result<ReadyWhenWait, InvalidReadyWhen> {
    check(&config(&value), TASK, &data_with(json!({ "port": 4200 })))
}

fn wait(timeout_ms: u32, description: &str) -> ReadyWhenWait {
    ReadyWhenWait {
        timeout_ms,
        description: description.to_string(),
    }
}

#[test]
fn prints_a_number_as_js_does() {
    let data = data_with(json!({ "n": 1658206780088562.2 }));
    let url = normalize_with(json!({ "url": "http://h/{options.n}" }), &data, &[]);
    assert_eq!(
        url.unwrap().unwrap().check,
        ReadyCheck::Url("http://h/1658206780088562.2".to_string())
    );
}

#[test]
fn fails_on_fallbacks_nested_deeper_than_its_stack() {
    let deep = "{options.unset ?? ".repeat(5000) + "4200" + &"}".repeat(5000);
    assert_eq!(
        check_of(json!({ "port": deep.clone() })),
        Err(invalid("Fallbacks nest too deep"))
    );
    assert!(nests_too_deep(&config(&json!({ "command": deep }))));
    let shallow = "{options.unset ?? ".repeat(64) + "4200" + &"}".repeat(64);
    assert!(!nests_too_deep(&config(
        &json!({ "port": shallow.clone() })
    )));
    // Half of the orchestrator thread's stack
    let resolved = std::thread::Builder::new()
        .stack_size(1024 * 1024)
        .spawn(move || check_of(json!({ "port": shallow })))
        .unwrap()
        .join()
        .unwrap();
    assert_eq!(resolved, Ok(wait(600_000, "port 4200")));
}

#[test]
fn keeps_the_knobs_and_fills_in_the_default_timeout() {
    assert_eq!(
        normalized(json!({ "url": "http://localhost:4200", "timeout": 5, "interval": 2 })),
        NormalizedReadyWhen {
            timeout_ms: 5,
            interval_ms: Some(2),
            check: ReadyCheck::Url("http://localhost:4200".to_string()),
        }
    );
    assert_eq!(
        normalized(json!({ "port": 3000 })),
        NormalizedReadyWhen {
            timeout_ms: 600_000,
            interval_ms: None,
            check: ReadyCheck::Port {
                port: 3000,
                host: None
            },
        }
    );
    assert_eq!(
        normalized(json!({ "port": 3000, "host": "localhost" })).check,
        ReadyCheck::Port {
            port: 3000,
            host: Some("localhost".to_string())
        }
    );
    assert_eq!(
        normalized(json!({ "logMatches": "a" })).check,
        ReadyCheck::LogMatches(vec!["a".to_string()])
    );
    // JSON may carry an integer as a float
    assert_eq!(
        normalized(json!({ "port": 80, "timeout": 5.0 })).timeout_ms,
        5
    );
}

#[test]
fn resolves_placeholders_and_leaves_other_braces_alone() {
    assert_eq!(
        normalized(json!({
            "url": "http://{options.host}:{options.port}/graphql?query={__typename}"
        }))
        .check,
        ReadyCheck::Url("http://dev.local:4200/graphql?query={__typename}".to_string())
    );
    assert_eq!(
        normalized(json!({ "port": "{options.port}", "host": "{options.host}" })).check,
        ReadyCheck::Port {
            port: 4200,
            host: Some("dev.local".to_string())
        }
    );
    let command = |config| match normalized(config).check {
        ReadyCheck::Command { command, .. } => command,
        other => panic!("not a command: {other:?}"),
    };
    assert_eq!(
        command(json!({
            "command": "docker inspect --format='{{.State.Health.Status}}' {projectName}-db && test -f {workspaceRoot}/{projectRoot}/${MARKER:-ready}"
        })),
        "docker inspect --format='{{.State.Health.Status}}' app-db && test -f /workspace/apps/app/${MARKER:-ready}"
    );
    assert_eq!(
        normalized(json!({ "logMatches": ["listening on {options.server.port}", "{ready}"] }))
            .check,
        ReadyCheck::LogMatches(vec!["listening on 0".to_string(), "{ready}".to_string()])
    );
    assert_eq!(
        command(json!({ "command": "test \"${options}\" = ready || {projectName.x}" })),
        "test \"${options}\" = ready || {projectName.x}"
    );
    assert_eq!(
        command(json!({ "command": "glob {env.ts,env.d.ts} {a,{projectRoot}}" })),
        "glob {env.ts,env.d.ts} {a,apps/app}"
    );
}

#[test]
fn resolves_the_fallbacks() {
    let data = data_with(json!({
        "port": 4200,
        "host": "dev.local",
        "empty": "",
        "zero": 0,
        "no": false,
        "list": ["a", "b"],
    }));
    let vars = [
        ("READY_PORT", "5000"),
        ("READY_EMPTY", ""),
        ("APP.HTTP-PORT", "5001"),
        ("ProgramFiles(x86)", "5002"),
    ];
    for (tokens, url) in [
        ("{options.port ?? env.READY_PORT ?? 3000}", "http://h/4200"),
        ("{options.unset ?? env.READY_PORT ?? 3000}", "http://h/5000"),
        (
            "{options.empty ?? env.READY_EMPTY ?? 3000}",
            "http://h/3000",
        ),
        (
            "{options.unset ?? env.APP.HTTP-PORT ?? 3000}",
            "http://h/5001",
        ),
        (
            "{options.unset ?? env.ProgramFiles(x86) ?? 3000}",
            "http://h/5002",
        ),
        (
            "{options.zero ?? 1}/{options.no ?? true}",
            "http://h/0/false",
        ),
        ("{options.constructor ?? 3000}", "http://h/3000"),
        ("{options.unset ?? env.toString ?? 3000}", "http://h/3000"),
        (
            "{options.unset ?? {projectName}/{options.port}}",
            "http://h/app/4200",
        ),
        ("{ options.port }", "http://h/4200"),
        (
            "{options.list.1}/{options.list.length}/{options.host.length ?? x}",
            "http://h/b/2/x",
        ),
    ] {
        let normalized =
            normalize_with(json!({ "url": format!("http://h/{tokens}") }), &data, &vars)
                .unwrap()
                .unwrap();
        assert_eq!(
            normalized.check,
            ReadyCheck::Url(url.to_string()),
            "{tokens}"
        );
    }
}

#[test]
fn treats_a_boolean_as_an_unset_host_or_port() {
    for flag in [true, false] {
        let data = data_with(json!({ "host": flag, "port": flag }));
        assert_eq!(
            normalize_with(
                json!({ "port": "{options.port ?? 5173}", "host": "{options.host ?? localhost}" }),
                &data,
                &[]
            )
            .unwrap()
            .unwrap()
            .check,
            ReadyCheck::Port {
                port: 5173,
                host: Some("localhost".to_string())
            }
        );
        assert_eq!(
            normalize_with(
                json!({ "port": 3000, "host": "{options.host}" }),
                &data,
                &[]
            ),
            Err(invalid("\"{options.host}\" has no value"))
        );
    }
}

#[test]
fn skips_the_check_when_the_server_picks_the_port() {
    for (config, options) in [
        (json!({ "port": 0 }), json!({})),
        (json!({ "port": "auto" }), json!({})),
        (
            json!({ "port": "{options.port ?? 4200}" }),
            json!({ "port": 0 }),
        ),
        (
            json!({ "port": "{options.port ?? 4200}" }),
            json!({ "port": "0" }),
        ),
        (
            json!({ "port": "{options.port ?? 4200}" }),
            json!({ "port": "auto" }),
        ),
        (
            json!({ "port": "{options.port ?? 4200}" }),
            json!({ "port": "" }),
        ),
    ] {
        assert_eq!(
            normalize_with(config.clone(), &data_with(options.clone()), &[]),
            Ok(None),
            "{config} with {options}"
        );
    }
}

#[test]
fn treats_an_empty_env_var_as_an_unset_port() {
    assert_eq!(
        normalize_with(
            json!({ "port": "{env.PORT ?? 4200}" }),
            &data(),
            &[("PORT", "")]
        )
        .unwrap()
        .unwrap()
        .check,
        ReadyCheck::Port {
            port: 4200,
            host: None
        }
    );
}

// A waiter in another process can't read PORT and checks the host, so the
// producer's process must check it too
#[test]
fn checks_the_host_when_the_server_picks_the_port() {
    assert_eq!(
        normalize_with(
            json!({ "port": "{env.PORT}", "host": "{options.host}" }),
            &data_with(json!({})),
            &[("PORT", "0")]
        ),
        Err(invalid("\"{options.host}\" has no value"))
    );
}

#[test]
fn reads_env_tokens_with_the_platform_case_rule() {
    let normalize_port = |config| normalize_with(config, &data(), &[("Port", "5000")]);
    let port = normalize_port(json!({ "port": "{env.PORT}" }));
    if cfg!(windows) {
        assert_eq!(
            port.unwrap().unwrap().check,
            ReadyCheck::Port {
                port: 5000,
                host: None
            }
        );
    } else {
        assert_eq!(port, Err(invalid("\"{env.PORT}\" has no value")));
    }
    assert_eq!(
        normalize_port(json!({ "port": "{env.READY_PORT}" })),
        Err(invalid("\"{env.READY_PORT}\" has no value"))
    );
}

#[test]
fn rejects_invalid_config() {
    let url = "\"url\" must be an http or https URL";
    let port = "\"port\" must be an integer from 0 to 65535, or \"auto\"";
    for (config, reason) in [
        (json!({ "url": "ftp://x" }), url),
        (json!({ "url": "not a url" }), url),
        (
            json!({ "url": "http://localhost:{options.prot}" }),
            "\"{options.prot}\" has no value",
        ),
        (
            json!({ "command": "echo {options.server}" }),
            "\"{options.server}\" is not a string or a number",
        ),
        (json!({ "url": "http://localhost:{option.port}" }), url),
        (
            json!({ "url": "http://localhost:{options.prot ?? env.NX_READY_WHEN_UNSET}" }),
            "\"{options.prot ?? env.NX_READY_WHEN_UNSET}\" has no value",
        ),
        (
            json!({ "port": "{options.port ?? 4200 ?? env.PORT}" }),
            "\"{options.port ?? 4200 ?? env.PORT}\" has a fallback after the literal \"4200\" that can never be used",
        ),
        (
            json!({ "port": "{port}" }),
            "\"port\" contains an unknown placeholder",
        ),
        (json!({ "port": "{options.host}" }), port),
        // Only a port reads `auto` as a port the server picks
        (json!({ "url": "http://localhost:{options.hmrPort}" }), url),
    ] {
        assert_eq!(
            normalize_with(config.clone(), &data(), &[]),
            Err(invalid(reason)),
            "{config}"
        );
    }
}

#[test]
fn fills_in_the_default_timeout_of_a_signal() {
    assert_eq!(
        normalized(json!({ "signal": true })),
        NormalizedReadyWhen {
            timeout_ms: 600_000,
            interval_ms: None,
            check: ReadyCheck::Signal,
        }
    );
    assert_eq!(
        normalized(json!({ "signal": true, "timeout": 5000 })).timeout_ms,
        5000
    );
}

#[test]
fn gives_a_command_check_the_env_and_options_the_producer_runs_with() {
    let data = ReadyWhenData {
        options_json: r#"{"port":4400,"command":"serve"}"#.to_string(),
        ..data_with(json!({ "command": "serve", "port": 4400 }))
    };
    let normalized = normalize_with(
        json!({ "command": "check-ready" }),
        &data,
        &[("NX_TASK_ENV", "yes"), ("NX_READY_WHEN_PORT", "5001")],
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        normalized.check,
        ReadyCheck::Command {
            command: "check-ready".to_string(),
            env: env(&[
                ("NX_TASK_ENV", "yes"),
                ("NX_READY_WHEN_PORT", "5001"),
                ("NX_TASK_OPTIONS", r#"{"port":4400,"command":"serve"}"#),
            ]),
        }
    );
}

#[test]
fn turns_a_probe_into_its_config() {
    let config = normalized(json!({ "url": "http://h/{__typename}", "timeout": 5, "interval": 2 }))
        .to_probe_config()
        .unwrap();
    assert_eq!(config.url.as_deref(), Some("http://h/{__typename}"));
    assert_eq!((config.timeout, config.interval), (5, Some(2)));
    assert_eq!((config.port, config.command), (None, None));

    let config = normalized(json!({ "port": 3000, "host": "localhost" }))
        .to_probe_config()
        .unwrap();
    assert_eq!(
        (config.port, config.host.as_deref()),
        (Some(3000), Some("localhost"))
    );
    assert_eq!((config.timeout, config.interval), (600_000, None));

    let config = normalized(json!({ "port": 3000, "host": "local-ipv4" }))
        .to_probe_config()
        .unwrap();
    let host = config.host.unwrap();
    assert!(host.parse::<std::net::Ipv4Addr>().is_ok(), "{host}");

    let config = normalized(json!({ "command": "true" }))
        .to_probe_config()
        .unwrap();
    assert_eq!(config.command.as_deref(), Some("true"));
    assert!(config.env.unwrap().contains_key(TASK_OPTIONS_ENV));

    assert!(
        normalized(json!({ "logMatches": "a" }))
            .to_probe_config()
            .is_none()
    );
    assert!(
        normalized(json!({ "signal": true }))
            .to_probe_config()
            .is_none()
    );
}

#[test]
fn leaves_only_the_values_that_read_the_env_to_the_producer_process() {
    assert_eq!(
        check_of(json!({ "url": "http://localhost:{options.port}" })),
        Ok(wait(600_000, "url http://localhost:4200"))
    );
    // options.port has a value, so the env is never read
    assert_eq!(
        check_of(json!({ "port": "{options.port ?? env.PORT}" })),
        Ok(wait(600_000, "port 4200"))
    );
    assert_eq!(
        check_of(json!({ "port": "{options.unset ?? env.PORT}", "host": "h", "timeout": 5 })),
        Ok(wait(5, "port h:{options.unset ?? env.PORT}"))
    );
    assert_eq!(
        check_of(json!({ "logMatches": ["on {env.PORT}", "ready"] })),
        Ok(wait(600_000, "logMatches \"on {env.PORT}\", \"ready\""))
    );
    assert_eq!(
        check_of(json!({ "command": "curl {env.URL}" })),
        Ok(wait(600_000, "command \"curl {env.URL}\""))
    );
    assert_eq!(
        check_of(json!({ "signal": true })),
        Ok(wait(600_000, "signal"))
    );
    assert_eq!(
        resolve(
            &config(&json!({ "url": "http://localhost:{env.PORT}" })),
            TASK,
            &data(),
            None
        )
        .unwrap()
        .check,
        ResolvedCheck::Url(MaybeDeferred::Deferred(
            "http://localhost:{env.PORT}".to_string()
        ))
    );
}

#[test]
fn waits_for_the_producer_to_start_when_the_server_picks_the_port() {
    assert_eq!(
        check_of(json!({ "port": "auto", "host": "h" })),
        Ok(wait(600_000, "port h:auto"))
    );
    assert_eq!(check_of(json!({ "port": 0 })), Ok(wait(600_000, "port 0")));
}

#[test]
fn check_rejects_what_it_can_check_without_the_env() {
    for (config, reason) in [
        (
            json!({ "port": "{options.prot}" }),
            "\"{options.prot}\" has no value",
        ),
        (
            json!({ "port": "{env.PORT}", "host": "{options.prot}" }),
            "\"{options.prot}\" has no value",
        ),
    ] {
        assert_eq!(check_of(config), Err(invalid(reason)));
    }
}

#[test]
fn describes_a_timeout() {
    assert_eq!(
        check_of(json!({ "port": 4200, "timeout": 90_000 }))
            .unwrap()
            .timeout_message(TASK),
        "Task \"app:serve\" did not become ready within 1m 30s (readyWhen: port 4200). \
             If it needs longer, set \"timeout\": 180000 in the target's \"readyWhen\", as { \"...\": true, \"timeout\": 180000 } to keep an inferred check. \
             To change the check, set \"readyWhen\" on the target or in \"targetDefaults\" in nx.json, or set it to null to turn it off."
    );
    assert!(
        timeout_message(TASK, MAX_DURATION, "signal").contains("set \"timeout\": 2147483647 in")
    );
    assert!(
        normalized(json!({ "port": 3000, "host": "local-ip", "timeout": 1500 }))
            .timeout_message(TASK)
            .contains("within 1.5s (readyWhen: port local-ip:3000)")
    );
}

#[test]
fn describes_a_producer_that_is_not_ready() {
    assert_eq!(
        not_ready_message(TASK, NotReadyReason::WasStopped),
        "Task \"app:serve\" was stopped before it became ready."
    );
    assert_eq!(
        not_ready_message(TASK, NotReadyReason::Exited),
        "Task \"app:serve\" exited before it became ready."
    );
    assert_eq!(
        producer_failed_message(TASK),
        "Task \"app:serve\" failed its readiness check in the process that started it."
    );
}
