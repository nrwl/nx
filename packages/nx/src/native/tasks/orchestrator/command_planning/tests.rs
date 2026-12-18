use serde_json::{Value, json};

use super::*;

fn plan_json(plan: &CommandsPlan) -> Value {
    let styles: Vec<Value> = plan
        .styles
        .iter()
        .map(|s| {
            let mut style = serde_json::Map::new();
            for (key, value) in [
                ("prefix", &s.prefix),
                ("prefixColor", &s.prefix_color),
                ("color", &s.color),
                ("bgColor", &s.bg_color),
            ] {
                if let Some(value) = value {
                    style.insert(key.into(), json!(value));
                }
            }
            Value::Object(style)
        })
        .collect();
    let mut value = json!({
        "commands": plan.commands,
        "headers": plan.headers,
        "cwd": plan.cwd,
        "env": plan.env,
        "parallel": plan.parallel,
        "styles": styles,
        "readyWhen": plan.ready_when,
    });
    if let Some(tty) = plan.tty {
        value["tty"] = json!(tty);
    }
    if !plan.warnings.is_empty() {
        value["warnings"] = json!(plan.warnings);
    }
    value
}

fn plan(input: &str, env: &[(&str, &str)]) -> Result<CommandsPlan, PlanError> {
    let options = run_commands_options(input, false)?;
    let mut dotenv = DotEnvFiles::default();
    plan_plain_commands(
        &options,
        &mut PlanContext {
            task_id: "proj:t",
            root: "/ws",
            base_env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            exec_path: "/node/bin/node",
            color_supported: false,
            dotenv: &mut dotenv,
            windows: false,
        },
    )
}

#[test]
fn reads_nx_load_dot_env_files_only_for_an_env_file() {
    let mut dotenv = DotEnvFiles::default();
    let options = run_commands_options(
        r#"{"overrides": {}, "options": {"command": "echo"}}"#,
        false,
    )
    .unwrap();
    let planned = plan_plain_commands(
        &options,
        &mut PlanContext {
            task_id: "proj:t",
            root: "C:\\ws",
            base_env: HashMap::from([
                ("nx_load_dot_env_files".into(), "false".into()),
                ("Nx_Load_Dot_Env_Files".into(), "true".into()),
            ]),
            exec_path: "C:\\node\\node.exe",
            color_supported: false,
            dotenv: &mut dotenv,
            windows: true,
        },
    );
    assert!(planned.is_ok(), "{planned:?}");
}

// Expectations below are what `planPlainCommands` returns for the same input
#[test]
fn forwards_unknown_options_args_and_unparsed_arguments() {
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--foo", "bar", "--name=a b", "--cwd", "x", "pos"] },
        "options": { "command": "echo hi", "args": "--watch", "port": 3000, "cwd": "apps/../a/" }
    }"#;
    let planned = plan(input, &[("PATH", "/usr/bin"), ("NX_PREFIX_OUTPUT", "1")]).unwrap();
    assert_eq!(
        planned.commands,
        ["echo hi --port=3000 --watch --foo bar --name=\"a b\" pos"]
    );
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--foo", "bar", "--name=a b", "--cwd", "x", "pos"] },
        "options": { "command": "echo hi", "port": 3000, "cwd": "apps/../a/" }
    }"#;
    let planned = plan(input, &[("PATH", "/usr/bin"), ("NX_PREFIX_OUTPUT", "1")]).unwrap();
    assert_eq!(
        planned.commands,
        ["echo hi --port=3000 --foo bar --name=\"a b\" pos"]
    );
    assert_eq!(
        planned.headers,
        ["> echo hi --port=3000 --foo bar --name=\"a b\" pos\r\n\r\n"]
    );
    assert_eq!(planned.cwd, "/ws/a/");
    assert_eq!(
        planned.env,
        HashMap::from([(
            "PATH".to_string(),
            "/ws/a/node_modules/.bin:/ws/node_modules/.bin:/node_modules/.bin:/node/bin:/usr/bin"
                .to_string()
        )])
    );
}

#[test]
fn interpolates_args_tokens_with_env_fallbacks() {
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--foo=1", "--foo=2", "--x", "-1.5"] },
        "options": { "commands": [
            "echo {args.foo} {args.x} {args.missing ?? env.HOME ?? none} { args }",
            { "command": "echo $& {args}", "forwardAllArgs": false }
        ] }
    }"#;
    let planned = plan(input, &[("HOME", "/home/u")]).unwrap();
    assert_eq!(
        planned.commands,
        [
            "echo 1,2 -1.5 /home/u ",
            "echo $& --foo=1 --foo=2 --x -1.5 "
        ]
    );
}

#[test]
fn expands_dollar_patterns_as_string_replace_does() {
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--a=$&"] },
        "options": { "command": "x {args} y", "args": "$` $' $1 $$ $<n>" }
    }"#;
    assert_eq!(
        plan(input, &[]).unwrap().commands,
        ["x --a=\"{args}\" x   y $1 $ $<n> y"]
    );
}

#[test]
fn leaves_what_it_cannot_read_exactly_to_js() {
    for (unparsed, reason) in [(
        r#"["--constructor"]"#,
        "JS looks 'constructor' up on objects' prototypes",
    )] {
        let input = format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": {unparsed} }}, "options": {{ "command": "echo" }} }}"#
        );
        assert_eq!(
            plan(&input, &[]).unwrap_err(),
            PlanError::Unread(reason.into())
        );
    }
}

#[test]
fn parses_short_option_groups_by_utf16_code_units_as_yargs_does() {
    let json = |argv: Object| -> Value {
        serde_json::from_str(&JsValue::Object(argv).stringify()).unwrap()
    };
    // yargs-parser's, less the keys half a surrogate pair makes
    for (args, want) in [
        (
            &["-m=🎉 release"][..],
            json!({ "_": [], "m": "🎉 release" }),
        ),
        (&["-a😀"], json!({ "_": [], "a": "😀" })),
        (&["-x🎉", "y"], json!({ "_": ["y"], "x": "🎉" })),
        (&["-🎉", "foo"], json!({ "_": [] })),
        (&["-🎉.b=c"], json!({ "_": [] })),
    ] {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        assert_eq!(json(parse_unparsed(&args).unwrap()), want, "{args:?}");
    }
    assert_eq!(
        json(parse_args_string("-m=🎉 release").unwrap()),
        json!({ "_": ["release"], "m": "🎉" })
    );
}

#[test]
fn reads_args_with_yargs_as_parse_args_does() {
    // Past `--`, only `yargs(args)` defines `cwd`, so JS drops `sub`
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--args=--cwd sub", "--", "--cwd", "sub"], "args": "--cwd sub" },
        "options": { "command": "echo" }
    }"#;
    assert_eq!(plan(input, &[]).unwrap().commands, ["echo --cwd sub --"]);
    // An unknown option is forwarded only while `args` leaves it `===`
    for (options, args, want) in [
        (r#"{"port": 3000}"#, "--port=4000", "echo --port=4000"),
        (
            r#"{"port": 3000}"#,
            "--port=3000",
            "echo --port=3000 --port=3000",
        ),
        (r#"{"port": "3000"}"#, "--port=3000", "echo --port=3000"),
        (r#"{"o": {"a": 1}}"#, "--o.a=1", "echo --o.a=1"),
    ] {
        let mut input: Value = serde_json::from_str(options).unwrap();
        input["command"] = json!("echo");
        input["args"] = json!(args);
        let input = json!({ "overrides": { "__overrides_unparsed__": [] }, "options": input });
        assert_eq!(
            plan(&input.to_string(), &[]).unwrap().commands,
            [want],
            "{args}"
        );
    }
    // A 1 bumps `_` into the string "1", which JS throws on pushing to
    for (args, thrown) in [
        ("--_ 1", None),
        ("--_ 1 --", None),
        ("--_ 1 --_.a=1 x", None),
        ("--_ 1 x", Some("argv._.push is not a function")),
        (
            "--_=1 -- y",
            Some("argv[notFlagsArgv].push is not a function"),
        ),
    ] {
        let thrown = thrown.map(|message| PlanError::thrown(JsError::error(message)));
        assert_eq!(parse_args_string(args).err(), thrown, "{args}");
    }
}

#[test]
fn warns_of_unknown_options_it_does_not_forward_as_normalize_options_does() {
    // What `planPlainCommands` warns of, in `Object.keys` order
    for (overrides, options, command, dropped) in [
        (
            "[]",
            r#"{"command": "echo", "obj": {"x": 1}, "9": [1], "arr": [], "1": {"a": 2}, "flag": true}"#,
            "echo --flag=true",
            &["1", "9", "obj", "arr"][..],
        ),
        (
            r#"["--obj.y=2"]"#,
            r#"{"command": "echo", "obj": {"x": 1}, "arr": [1]}"#,
            "echo --obj.y=2",
            &["arr"],
        ),
        (
            "[]",
            r#"{"command": "echo {args.obj}", "obj": {"x": 1}}"#,
            "echo [object Object]",
            &[],
        ),
        (
            "[]",
            r#"{"commands": [{"command": "echo", "forwardAllArgs": false}], "obj": {"x": 1}}"#,
            "echo",
            &[],
        ),
        (
            "[]",
            r#"{"command": "echo", "args": "--obj.x=1", "obj": {"x": 1}}"#,
            "echo --obj.x=1",
            &[],
        ),
    ] {
        let input = format!(
            r#"{{"overrides": {{"__overrides_unparsed__": {overrides}}}, "options": {options}}}"#
        );
        let planned = plan(&input, &[]).unwrap();
        assert_eq!(planned.commands, [command]);
        let want: Vec<String> = dropped
            .iter()
            .map(|option| format!("Option \"{option}\" was not forwarded to the command for proj:t because its value is an object or array. Use \"args\" to pass extra values to the command."))
            .collect();
        assert_eq!(planned.warnings, want, "{options}");
    }
}

#[test]
fn throws_what_run_commands_throws_in_its_order() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing.env");
    let missing = missing.to_str().unwrap();
    let enoent = format!(
        "Cannot open {missing}: {}",
        std::fs::read(missing).unwrap_err()
    );
    let thrown = |options: Value| {
        let input = json!({ "overrides": { "__overrides_unparsed__": [] }, "options": options });
        match plan(&input.to_string(), &[]) {
            Err(PlanError::Thrown { error, warnings }) => (error.message, warnings),
            other => panic!("{options}: {other:?}"),
        }
    };
    let ready_when = "ERROR: Bad executor config for run-commands - \"readyWhen\" can only be used when \"parallel=true\".";
    // `normalizeOptions` warns before `runCommands` throws
    assert_eq!(
        thrown(json!({ "commands": ["a"], "readyWhen": "up", "parallel": false, "obj": {} })),
        (
            ready_when.to_string(),
            vec!["Option \"obj\" was not forwarded to the command for proj:t because its value is an object or array. Use \"args\" to pass extra values to the command.".to_string()]
        )
    );
    // The env is built when a fallback first reads it, so these come first
    assert_eq!(
        thrown(json!({ "commands": ["a", "b"], "readyWhen": "up", "parallel": false, "envFile": missing })).0,
        ready_when
    );
    assert_eq!(
        thrown(json!({ "command": "echo {args.x ?? 1 ?? env.A}", "envFile": missing })).0,
        "\"{args.x ?? 1 ?? env.A}\" has a fallback after the literal \"1\" that can never be used"
    );
    let mixed =
        "Command should not contain both {args} and {args.*} values. Please choose one to use.";
    assert_eq!(
        thrown(json!({ "commands": ["echo {args} {args.y}", "echo {args.x ?? env.A}"], "envFile": missing })).0,
        mixed
    );
    // A command before reads it first
    assert_eq!(
        thrown(json!({ "commands": ["echo {args.x ?? env.A}", "echo {args} {args.y}"], "envFile": missing })).0,
        enoent.clone()
    );
    // The run reports what building its env throws
    let input = json!({ "overrides": { "__overrides_unparsed__": [] }, "options": { "command": "echo", "envFile": missing } });
    let planned = plan(&input.to_string(), &[]).unwrap();
    assert_eq!(planned.env_error, Some(enoent));
    // No commands build no env
    let input = json!({ "overrides": { "__overrides_unparsed__": [] }, "options": { "commands": [], "envFile": missing } });
    assert!(plan(&input.to_string(), &[]).unwrap().commands.is_empty());
    // dotenv reads a leading ~ from the home directory
    let in_home = std::env::home_dir()
        .unwrap()
        .join("nx-missing-env-file.env");
    assert_eq!(
        thrown(
            json!({ "command": "echo {args.x ?? env.A}", "envFile": "~/nx-missing-env-file.env" })
        )
        .0,
        format!(
            "Cannot open {}: {}",
            in_home.display(),
            std::fs::read(&in_home).unwrap_err()
        )
    );
}

#[test]
fn leaves_deeply_nested_fallbacks_to_js() {
    let nested =
        |depth: usize| format!("echo {}x{}", "{args.a ?? ".repeat(depth), "}".repeat(depth));
    let input = |command: String| {
        format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {{ "command": {command:?} }} }}"#
        )
    };
    assert_eq!(plan(&input(nested(64)), &[]).unwrap().commands, ["echo x"]);
    assert_eq!(
        plan(&input(nested(2000)), &[]).unwrap_err(),
        PlanError::Unread("Fallbacks nest too deep".into())
    );
}

#[test]
fn expands_an_env_file_around_the_keys_js_holds_undefined() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(".env.f");
    std::fs::write(
        &file,
        "NX_TASK_TARGET_CONFIGURATION=production\nA=${NX_TASK_TARGET_CONFIGURATION}\nB=${NX_SKIP_NX_CACHE:-d}\nC=${NX_TASK_TARGET_CONFIGURATION:+set}",
    )
    .unwrap();
    let input = format!(
        r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {{ "command": "echo", "envFile": {:?} }} }}"#,
        file.to_str().unwrap()
    );
    // Their `undefined` hides the file's own value from its references
    let planned = plan(&input, &[]).unwrap();
    let env = |planned: &CommandsPlan, key: &str| planned.env.get(key).cloned();
    assert_eq!(
        [
            "NX_TASK_TARGET_CONFIGURATION",
            "A",
            "B",
            "C",
            "NX_SKIP_NX_CACHE"
        ]
        .map(|k| env(&planned, k)),
        [
            Some("production".into()),
            Some(String::new()),
            Some("d".into()),
            Some(String::new()),
            None
        ]
    );
    let planned = plan(&input, &[("NX_TASK_TARGET_CONFIGURATION", "dev")]).unwrap();
    assert_eq!(
        ["NX_TASK_TARGET_CONFIGURATION", "A", "C"].map(|k| env(&planned, k)),
        [Some("dev".into()), Some("dev".into()), Some("set".into())]
    );
}

#[test]
fn parses_long_options_as_yargs_does() {
    let args: Vec<String> = [
        "--a=\"q\"",
        "--b",
        "v",
        "--c",
        "--d",
        "-2",
        "--no-e",
        "--=x=y",
        "---",
        "--_=u",
        "p",
        "--",
        "--f",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    assert_eq!(
        JsValue::Object(parse_unparsed(&args).unwrap()).stringify(),
        r#"{"_":["---","u","p","--f"],"a":"q","b":"v","c":true,"d":"-2","e":false,"-":"x=y"}"#
    );
}

#[test]
fn forwards_and_reads_short_options_as_plan_plain_commands_does() {
    let input = |unparsed: &str, command: &str| {
        format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": {unparsed} }}, "options": {{ "command": {command:?} }} }}"#
        )
    };
    // What `planPlainCommands` plans for each
    for (unparsed, command, want) in [
        (
            r#"["-p", "3000", "-abc", "-n5"]"#,
            "serve",
            "serve -p 3000 -abc -n5",
        ),
        (
            r#"["-p", "3000"]"#,
            "serve --port={args.p}",
            "serve --port=3000",
        ),
        (r#"["-x", "--a\nb=c"]"#, "echo", "echo -x --a\nb=c"),
    ] {
        let planned = plan(&input(unparsed, command), &[]).unwrap();
        assert_eq!(planned.commands, [want], "{unparsed}");
    }
}

#[test]
fn parses_short_options_and_line_breaks_as_yargs_does() {
    // What `normalizeArgs` returns for each
    for (args, want) in [
        (&["-=.x=y", "-k"][..], r#"{"_":[],"k":true}"#),
        (&["-a.b=c"], r#"{"_":[],"a.b":"c"}"#),
        (&["-a.=b=c"], r#"{"_":[],"a.":"b=c"}"#),
        (&["-a.b", "v"], r#"{"_":[],"a.b":"v"}"#),
        (&["-a.b", "-v"], r#"{"_":[],"a.b":true,"v":true}"#),
        (&["-p", "3000"], r#"{"_":[],"p":"3000"}"#),
        (&["-abc=1"], r#"{"_":[],"a":true,"b":true,"c":"1"}"#),
        (&["-n5"], r#"{"_":[],"n":"5"}"#),
        (&["-a-"], r#"{"_":[],"a":"-"}"#),
        (&["-p", "--", "q"], r#"{"_":["q"],"p":"--"}"#),
        (&["-x\u{2028}y"], r#"{"_":[],"x":"\u2028y"}"#),
        (&["-a.b\u{2028}=c"], r#"{"_":[],"a.b":true}"#),
        (&["--a\nb=c"], r#"{"_":[],"a":true}"#),
        (&["--a=b\nc"], r#"{"_":[],"a":"b\nc"}"#),
        (&["--no-x\ny"], r#"{"_":[],"x":false}"#),
        (&["--\nx"], r#"{"_":["--\nx"]}"#),
        (&["-ab", "-1"], r#"{"_":[],"a":true,"b":"-1"}"#),
        (&["-ab", "--"], r#"{"_":[],"a":true,"b":"--"}"#),
    ] {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let got = JsValue::Object(parse_unparsed(&args).unwrap()).stringify();
        let got: Value = serde_json::from_str(&got).unwrap();
        assert_eq!(
            got,
            serde_json::from_str::<Value>(want).unwrap(),
            "{args:?}"
        );
    }
}

/// Replays what `normalizeArgs` parses from random `__unparsed__` arrays and
/// `args` strings, from `fixtures/gen-yargs-corpus.js`, which
/// `parity-corpora.spec.ts` keeps in step
#[test]
fn parses_args_as_yargs_does_on_a_corpus() {
    #[derive(serde::Deserialize)]
    struct Corpus {
        unparsed: Vec<Case<Vec<String>>>,
        args: Vec<Case<String>>,
    }
    #[derive(serde::Deserialize)]
    struct Case<T> {
        args: T,
        parsed: Value,
    }
    // JS's throw is `null`
    let json = |argv: Result<Object, PlanError>| match argv {
        Ok(argv) => serde_json::from_str(&JsValue::Object(argv).stringify()).unwrap(),
        Err(PlanError::Thrown { .. }) => Value::Null,
        Err(PlanError::Unread(reason)) => json!({ "unread": reason }),
    };
    let corpus: Corpus = serde_json::from_str(include_str!("fixtures/yargs-corpus.json")).unwrap();
    let mut failures = 0;
    let mut check = |input: &dyn std::fmt::Debug, got: Value, want: &Value| {
        if got != *want {
            failures += 1;
            if failures < 10 {
                eprintln!("{input:?}\n  got  {got:?}\n  want {want}");
            }
        }
    };
    for case in &corpus.unparsed {
        check(&case.args, json(parse_unparsed(&case.args)), &case.parsed);
    }
    // `parsedArgs`, where `__unparsed__`'s `_` replaces the one `args` gives
    for case in &corpus.args {
        let parsed = (!case.args.is_empty())
            .then(|| parse_args_string(&case.args))
            .transpose()
            .map(|argv| {
                let mut parsed = argv.unwrap_or_default();
                parsed.set("_", JsValue::Array(vec![]));
                parsed
            });
        check(&case.args, json(parsed), &case.parsed);
    }
    assert_eq!(failures, 0);
}

/// Replays `planPlainCommands`' plans after `combineOptionsForExecutor` for
/// random input, from `fixtures/gen-corpus.js`: `fixtures/corpus.json`, which
/// `parity-corpora.spec.ts` keeps in step with JS, or `PLAN_COMMANDS_CORPUS`
#[test]
fn matches_plan_plain_commands_on_a_corpus() {
    let path =
        std::env::var("PLAN_COMMANDS_CORPUS").unwrap_or_else(|_| format!("{FIXTURES}/corpus.json"));
    let (planned, thrown) = replay_corpus(&path, "/ws/root", false);
    // Declining is always safe, so only this catches a slide into it
    assert!(planned >= 126, "Rust plans only {planned} of the corpus");
    assert!(
        thrown >= 37,
        "Rust throws as JS does for only {thrown} of the corpus"
    );
}

/// The same, from `fixtures/gen-corpus.js win32`: JS's run-commands with
/// `path.win32` on a Windows `process.platform`
#[test]
fn matches_plan_plain_commands_on_windows_on_a_corpus() {
    let (planned, thrown) = replay_corpus(
        &format!("{FIXTURES}/win32-corpus.json"),
        "C:\\ws\\root",
        true,
    );
    assert!(planned >= 118, "Rust plans only {planned} of the corpus");
    assert!(
        thrown >= 23,
        "Rust throws as JS does for only {thrown} of the corpus"
    );
}

const FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/native/tasks/orchestrator/command_planning/fixtures"
);

/// Rust words file errors its own way, so any file error matches Node's `Error: ECODE: ...`
fn same_throw(want: &Option<String>, got: &str) -> bool {
    let Some(want) = want else { return false };
    let node_fs = want
        .strip_prefix("Error: E")
        .and_then(|rest| rest.split_once(':'))
        .is_some_and(|(code, rest)| {
            code.chars().all(|c| c.is_ascii_uppercase())
                && (rest.contains(", open '") || rest.contains(", stat '"))
        });
    // Rust drops JS's `Error: ` or `TypeError: ` in front
    let message = want
        .split_once(": ")
        .filter(|(name, _)| name.ends_with("Error") && name.chars().all(char::is_alphanumeric))
        .map_or(want.as_str(), |(_, message)| message);
    match node_fs {
        true => got.starts_with("Cannot "),
        false => message == got,
    }
}

/// Plans each case as `plan_plain_commands` would, and counts how many
/// match; any that differs fails
fn replay_corpus(path: &str, root: &str, windows: bool) -> (usize, usize) {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Corpus<'a> {
        exec_path: String,
        color_supported: bool,
        #[serde(borrow)]
        cases: Vec<Case<'a>>,
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case<'a> {
        /// As JS ordered it, which `Value` would not keep
        #[serde(borrow)]
        input: &'a serde_json::value::RawValue,
        /// The workspace root, when not the corpus's
        root: Option<String>,
        verbose: bool,
        base_env: HashMap<String, String>,
        plan: Value,
        /// What JS throws, as `e.stack ?? e.message` words it
        thrown: Option<String>,
    }
    let text = std::fs::read_to_string(path).unwrap();
    let corpus: Corpus = serde_json::from_str(&text).unwrap();
    let fixtures = serde_json::to_string(FIXTURES).unwrap();
    let fixtures = &fixtures[1..fixtures.len() - 1];
    let mut dotenv = DotEnvFiles::default();
    let mut failures = 0;
    let mut planned = 0;
    let mut thrown = 0;
    let mut left_to_js: HashMap<String, usize> = HashMap::new();
    for case in corpus.cases {
        let input = case.input.get().replace("$FIXTURES", fixtures);
        let got = run_commands_options(&input, case.verbose).and_then(|o| {
            plan_plain_commands(
                &o,
                &mut PlanContext {
                    task_id: "proj:t",
                    root: case.root.as_deref().unwrap_or(root),
                    base_env: case.base_env,
                    exec_path: &corpus.exec_path,
                    color_supported: corpus.color_supported,
                    dotenv: &mut dotenv,
                    windows,
                },
            )
        });
        let want = &case.plan;
        let want_thrown = case.thrown.map(|t| t.replace("$FIXTURES", fixtures));
        match got {
            Ok(plan) if plan_json(&plan) == *want => planned += 1,
            // `planPlainCommands` throws what the run reports
            Ok(CommandsPlan {
                env_error: Some(message),
                ..
            }) if same_throw(&want_thrown, &message) => thrown += 1,
            Err(PlanError::Thrown { error, .. }) if same_throw(&want_thrown, &error.message) => {
                thrown += 1
            }
            Err(PlanError::Unread(reason)) => *left_to_js.entry(reason).or_default() += 1,
            got => {
                failures += 1;
                if failures < 10 {
                    let got = match got {
                        Ok(plan) => plan_json(&plan),
                        Err(e) => json!(format!("{e:?}")),
                    };
                    eprintln!("{input}\n  got  {got}\n  want {want} {want_thrown:?}");
                }
            }
        }
    }
    eprintln!("Planned {planned}, thrown {thrown}, left to JS: {left_to_js:#?}");
    assert_eq!(failures, 0);
    (planned, thrown)
}

fn options(input: &str, verbose: bool) -> Result<String, PlanError> {
    run_commands_options(input, verbose).map(|o| JsValue::Object(o).stringify())
}

/// What JS throws
fn thrown(message: &str) -> Result<String, PlanError> {
    Err(PlanError::thrown(JsError::error(message)))
}

fn stack(e: PlanError) -> String {
    match e {
        PlanError::Thrown { error, .. } => error.message,
        PlanError::Unread(reason) => reason,
    }
}

// Expectations below are what `combineOptionsForExecutor` returns for the same input
#[test]
fn merges_options_configuration_and_overrides_in_order() {
    let input = r#"{
        "overrides": { "forward-all-args": "false", "z": 1, "__overrides_unparsed__": ["--a"], "_": ["p"] },
        "configuration": "prod",
        "options": { "command": "echo a", "cwd": "x", "env": { "B": "1", "2": "2" } },
        "configurations": { "prod": { "cwd": "y", "readyWhen": "r" } }
    }"#;
    assert_eq!(
        options(input, true),
        Ok(r#"{"command":"echo a","cwd":"y","env":{"2":"2","B":"1"},"readyWhen":"r","forwardAllArgs":false,"z":1,"_":["p"],"__unparsed__":["--a"],"parallel":true,"color":false,"verbose":true}"#.into())
    );
}

#[test]
fn coerces_override_strings_as_js_does() {
    let input = r#"{
        "overrides": { "command": "a,b", "args": "--x", "readyWhen": "up", "parallel": "nottrue", "commands": "c,d" }
    }"#;
    assert_eq!(
        options(input, false),
        thrown(
            "Options did not match schema: {\n  \"command\": [\n    \"a\",\n    \"b\"\n  ],\n  \"args\": [\n    \"--x\"\n  ],\n  \"readyWhen\": [\n    \"up\"\n  ],\n  \"parallel\": false,\n  \"commands\": [\n    \"c\",\n    \"d\"\n  ],\n  \"__unparsed__\": [],\n  \"color\": false,\n  \"forwardAllArgs\": true\n}.\nShould only match one of \n - {\"required\":[\"commands\"]}\n - {\"required\":[\"command\"]}"
        )
    );
}

#[test]
fn reports_the_property_that_breaks_the_schema() {
    let input = r#"{ "overrides": {}, "options": { "commands": [{ "command": "a", "prefixColor": "pink" }] } }"#;
    let Err(PlanError::Thrown {
        error: JsError { message: error },
        ..
    }) = options(input, false)
    else {
        panic!("not a SchemaError")
    };
    assert!(
        error.starts_with("Property 'commands' does not match the schema.\n{\n  \"oneOf\": [\n    {\n      \"type\": \"object\","),
        "{error}"
    );
    let input = r#"{ "overrides": {}, "options": { "command": "a", "env": { "_": "p" } } }"#;
    assert_eq!(
        options(input, false),
        thrown("Schema does not support positional arguments. Argument 'p' found")
    );
}

#[test]
fn leaves_input_only_js_reads_exactly_to_the_executor() {
    // Each has a command, so the schema accepts what the guard declines
    for (input, reason) in [
        (
            r#"{ "overrides": { "constructor": "x" }, "options": { "command": "a" } }"#,
            "'constructor' names a property JS objects inherit",
        ),
        (
            r#"{ "overrides": { "has-own-property": "x" }, "options": { "command": "a" } }"#,
            "'has-own-property' names a property JS objects inherit",
        ),
        (
            r#"{ "overrides": {}, "options": { "command": "a", "env": { "toString": "x" } } }"#,
            "'toString' names a property JS objects inherit",
        ),
        (
            r#"{ "overrides": {}, "options": { "command": "a", "_": "pq" } }"#,
            "JS reads a string '_' as its characters",
        ),
        (
            r#"{ "overrides": {}, "options": { "command": "a", "_": { "length": 1 } } }"#,
            "JS reads an object '_' by its length",
        ),
        (
            r#"{ "overrides": {}, "options": "a", "configuration": "c", "configurations": { "c": { "command": "echo" } } }"#,
            "JS spreads options that are not an object",
        ),
        (
            r#"{ "overrides": {}, "options": { "command": "echo" }, "configuration": "c", "configurations": { "c": "a" } }"#,
            "JS assigns a configuration that is not an object",
        ),
        (
            r#"{ "overrides": {}, "options": { "command": "echo" }, "configuration": "c", "configurations": ["a"] }"#,
            "JS indexes configurations that are not an object",
        ),
    ] {
        let reason = PlanError::Unread(reason.into());
        assert_eq!(options(input, false), Err(reason), "{input}");
    }
    // Falsy, as JS tests them
    let input = r#"{ "overrides": { "_": 0 }, "options": { "command": "a" }, "configuration": "", "configurations": { "": { "cwd": 1 } } }"#;
    assert_eq!(
        options(input, false),
        Ok(r#"{"command":"a","__unparsed__":[],"parallel":true,"color":false,"forwardAllArgs":true}"#.into())
    );
}

/// Replays `combineOptionsForExecutor`'s results for random input, from
/// `executor_options/fixtures/gen-corpus.js`: `executor_options/fixtures/corpus.json`, which
/// `parity-corpora.spec.ts` keeps in step with JS, or `RUN_COMMANDS_OPTIONS_CORPUS`
#[test]
fn matches_combine_options_for_executor_on_a_corpus() {
    let path = std::env::var("RUN_COMMANDS_OPTIONS_CORPUS").unwrap_or_else(|_| {
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/native/tasks/executor_options/fixtures/corpus.json"
        )
        .into()
    });
    #[derive(serde::Deserialize)]
    struct Case<'a> {
        /// As JS ordered it, which `Value` would not keep
        #[serde(borrow)]
        input: &'a serde_json::value::RawValue,
        verbose: bool,
        ok: Option<String>,
        error: Option<String>,
    }
    let text = std::fs::read_to_string(path).unwrap();
    let cases: Vec<Case> = serde_json::from_str(&text).unwrap();
    let mut failures = 0;
    for case in cases {
        let input = case.input.get();
        let got = run_commands_options(input, case.verbose)
            .map(|o| JsValue::Object(o).stringify())
            .map_err(|e| stack(e).lines().next().unwrap_or_default().to_string());
        // Rust drops JS's `Error: ` in front
        let want = case.ok.ok_or_else(|| {
            let error = case.error.unwrap();
            error
                .strip_prefix("Error: ")
                .map_or(error.clone(), str::to_string)
        });
        if got != want {
            failures += 1;
            if failures < 10 {
                eprintln!("{input}\n  got  {got:?}\n  want {want:?}");
            }
        }
    }
    assert_eq!(failures, 0);
}
