use serde_json::{Value, json};

use super::*;
use crate::native::tasks::executor_options::run_commands_options;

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
    value
}

fn plan(input: &str, env: &[(&str, &str)]) -> Result<CommandsPlan, String> {
    let options = run_commands_options(input, false)?;
    let mut dotenv = DotEnvFiles::default();
    plan_plain_commands(
        &options,
        &mut PlanContext {
            root: "/ws",
            base_env: env
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            exec_path: "/node/bin/node",
            color_supported: false,
            dotenv: &mut dotenv,
        },
    )
}

// Expectations below are what `planPlainCommands` returns for the same input
#[test]
fn forwards_unknown_options_args_and_unparsed_arguments() {
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--foo", "bar", "--name=a b", "--cwd", "x", "pos"] },
        "options": { "command": "echo hi", "args": "--watch", "port": 3000, "cwd": "apps/../a/" }
    }"#;
    let declined = plan(input, &[("PATH", "/usr/bin"), ("NX_PREFIX_OUTPUT", "1")]).unwrap_err();
    assert_eq!(declined, "JS parses args with yargs");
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
    for (unparsed, reason) in [
        (
            r#"["--constructor"]"#,
            "yargs looks 'constructor' up on JS objects",
        ),
        (r#"["-a😀"]"#, "JS splits '-a😀' into UTF-16 code units"),
    ] {
        let input = format!(
            r#"{{ "overrides": {{ "__overrides_unparsed__": {unparsed} }}, "options": {{ "command": "echo" }} }}"#
        );
        assert_eq!(plan(&input, &[]).unwrap_err(), reason);
    }
    // Past `--`, only `yargs(args)` defines `cwd`, which says whether JS drops `sub`
    let input = r#"{
        "overrides": { "__overrides_unparsed__": ["--args=--cwd sub", "--", "--cwd", "sub"], "args": "--cwd sub" },
        "options": { "command": "echo" }
    }"#;
    assert_eq!(plan(input, &[]).unwrap_err(), "JS parses args with yargs");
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
        "Fallbacks nest too deep"
    );
}

#[test]
fn leaves_an_env_file_that_sets_a_key_js_holds_undefined_to_js() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(".env.f");
    std::fs::write(
        &file,
        "NX_TASK_TARGET_CONFIGURATION=production\nA=${NX_TASK_TARGET_CONFIGURATION}",
    )
    .unwrap();
    let input = format!(
        r#"{{ "overrides": {{ "__overrides_unparsed__": [] }}, "options": {{ "command": "echo", "envFile": {:?} }} }}"#,
        file.to_str().unwrap()
    );
    // JS expands `A` to "", as its `undefined` hides the file's value
    assert_eq!(
        plan(&input, &[]).unwrap_err(),
        "JS leaves NX_TASK_TARGET_CONFIGURATION undefined, which hides it from references in the envFile"
    );
    let planned = plan(&input, &[("NX_TASK_TARGET_CONFIGURATION", "dev")]).unwrap();
    assert_eq!(planned.env["A"], "dev");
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

/// Replays what `normalizeArgs` parses from random `__unparsed__` arrays, from
/// `fixtures/gen-yargs-corpus.js`, which `parity-corpora.spec.ts` keeps in step
#[test]
fn parses_unparsed_args_as_yargs_does_on_a_corpus() {
    #[derive(serde::Deserialize)]
    struct Case {
        args: Vec<String>,
        parsed: Value,
    }
    let text = include_str!("fixtures/yargs-corpus.json");
    let cases: Vec<Case> = serde_json::from_str(text).unwrap();
    let mut failures = 0;
    for case in &cases {
        let got = parse_unparsed(&case.args).map(|argv| JsValue::Object(argv).stringify());
        let got: Option<Value> = got.ok().map(|json| serde_json::from_str(&json).unwrap());
        if got.as_ref() != Some(&case.parsed) {
            failures += 1;
            if failures < 10 {
                eprintln!("{:?}\n  got  {got:?}\n  want {}", case.args, case.parsed);
            }
        }
    }
    assert_eq!(failures, 0, "of {}", cases.len());
}

/// Replays `planPlainCommands`' plans after `combineOptionsForExecutor` for
/// random input, from `fixtures/gen-corpus.js`: `fixtures/corpus.json`, which
/// `parity-corpora.spec.ts` keeps in step with JS, or `PLAN_COMMANDS_CORPUS`
#[test]
fn matches_plan_plain_commands_on_a_corpus() {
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
        verbose: bool,
        base_env: HashMap<String, String>,
        plan: Value,
    }
    let dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/native/tasks/orchestrator/core/plan_commands/fixtures"
    );
    let path =
        std::env::var("PLAN_COMMANDS_CORPUS").unwrap_or_else(|_| format!("{dir}/corpus.json"));
    let text = std::fs::read_to_string(path).unwrap();
    let corpus: Corpus = serde_json::from_str(&text).unwrap();
    let fixtures = serde_json::to_string(dir).unwrap();
    let fixtures = &fixtures[1..fixtures.len() - 1];
    let mut dotenv = DotEnvFiles::default();
    let mut failures = 0;
    let mut planned = 0;
    let mut left_to_js: HashMap<String, usize> = HashMap::new();
    for case in corpus.cases {
        let input = case.input.get().replace("$FIXTURES", fixtures);
        let got = run_commands_options(&input, case.verbose).and_then(|o| {
            plan_plain_commands(
                &o,
                &mut PlanContext {
                    root: "/ws/root",
                    base_env: case.base_env,
                    exec_path: &corpus.exec_path,
                    color_supported: corpus.color_supported,
                    dotenv: &mut dotenv,
                },
            )
        });
        let want = &case.plan;
        match got {
            Ok(plan) if plan_json(&plan) == *want => planned += 1,
            Err(_) if want.is_null() => {}
            Err(reason) => *left_to_js.entry(reason).or_default() += 1,
            Ok(plan) => {
                failures += 1;
                if failures < 10 {
                    eprintln!("{input}\n  got  {}\n  want {want}", plan_json(&plan));
                }
            }
        }
    }
    eprintln!("Left to JS: {left_to_js:#?}");
    assert_eq!(failures, 0);
    // Declining is always safe, so only this catches a slide into it
    assert!(planned >= 83, "Rust plans only {planned} of the corpus");
}
