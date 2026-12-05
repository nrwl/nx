use super::*;

fn options(input: &str, verbose: bool) -> Result<String, String> {
    run_commands_options(input, verbose).map(|o| JsValue::Object(o).stringify())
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
        Err("Options did not match schema: {\n  \"command\": [\n    \"a\",\n    \"b\"\n  ],\n  \"args\": [\n    \"--x\"\n  ],\n  \"readyWhen\": [\n    \"up\"\n  ],\n  \"parallel\": false,\n  \"commands\": [\n    \"c\",\n    \"d\"\n  ],\n  \"__unparsed__\": [],\n  \"color\": false,\n  \"forwardAllArgs\": true\n}.\nShould only match one of \n - {\"required\":[\"commands\"]}\n - {\"required\":[\"command\"]}".into())
    );
}

#[test]
fn reports_the_property_that_breaks_the_schema() {
    let input = r#"{ "overrides": {}, "options": { "commands": [{ "command": "a", "prefixColor": "pink" }] } }"#;
    let error = options(input, false).unwrap_err();
    assert!(
        error.starts_with("Property 'commands' does not match the schema.\n{\n  \"oneOf\": [\n    {\n      \"type\": \"object\","),
        "{error}"
    );
    let input = r#"{ "overrides": {}, "options": { "command": "a", "env": { "_": "p" } } }"#;
    assert_eq!(
        options(input, false),
        Err("Schema does not support positional arguments. Argument 'p' found".into())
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
        assert_eq!(options(input, false), Err(reason.to_string()), "{input}");
    }
    // Falsy, as JS tests them
    let input = r#"{ "overrides": { "_": 0 }, "options": { "command": "a" }, "configuration": "", "configurations": { "": { "cwd": 1 } } }"#;
    assert_eq!(
        options(input, false),
        Ok(r#"{"command":"a","__unparsed__":[],"parallel":true,"color":false,"forwardAllArgs":true}"#.into())
    );
}

/// Replays `combineOptionsForExecutor`'s results for random input, from
/// `fixtures/gen-corpus.js`: `fixtures/corpus.json`, which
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
            .map_err(|e| e.lines().next().unwrap_or_default().to_string());
        let want = case.ok.ok_or_else(|| case.error.unwrap());
        if got != want {
            failures += 1;
            if failures < 10 {
                eprintln!("{input}\n  got  {got:?}\n  want {want:?}");
            }
        }
    }
    assert_eq!(failures, 0);
}

fn json(text: &str) -> JsValue {
    serde_json::from_str(text).unwrap()
}

#[test]
fn merges_aliases_positionals_and_smart_defaults() {
    let task = json(
        r#"{
        "overrides": { "_": ["first", "2", "extra"], "P": "8080", "out-dir": "dist", "__overrides_unparsed__": ["--x"] },
        "configuration": "prod",
        "options": { "o": "options" },
        "configurations": { "prod": { "outDir": "prod" } }
    }"#,
    );
    let schema = json(
        r#"{ "properties": {
        "name": { "type": "string", "$default": { "$source": "argv", "index": 0 } },
        "count": { "type": "number", "$default": { "$source": "argv", "index": 1 } },
        "port": { "type": "number", "alias": "P", "minimum": 1 },
        "outDir": { "type": "string", "aliases": ["o"] },
        "project": { "type": "string", "$default": { "$source": "projectName" } },
        "cwd": { "type": "string", "$default": { "$source": "workingDirectory" } },
        "args": { "type": "array", "$default": { "$source": "unparsed" } },
        "nested": { "type": "object", "properties": { "on": { "type": "boolean", "default": true } }, "default": {} }
    } }"#,
    );
    let combined =
        combine_options_for_executor(&task, &schema, Some("proj"), Some("apps\\a"), true).unwrap();
    assert_eq!(
        JsValue::Object(combined.options).stringify(),
        r#"{"outDir":"dist","_":["extra"],"port":8080,"name":"first","count":2,"project":"proj","cwd":"apps/a","args":["--x"],"nested":{}}"#
    );
    assert_eq!(combined.warnings, Vec::<String>::new());
}

#[test]
fn tells_what_js_throws_from_what_only_js_knows() {
    let task = json(r#"{ "overrides": { "old": "x", "bad": 1 } }"#);
    let schema = json(
        r#"{ "properties": {
        "old": { "type": "string", "x-deprecated": "Use new." },
        "gone": { "type": "boolean", "x-deprecated": true }
    }, "additionalProperties": false }"#,
    );
    assert_eq!(
        combine_options_for_executor(&task, &schema, None, None, false),
        Err(CombineError::Thrown {
            message: "'bad' is not found in schema".into(),
            warnings: vec!["Option \"old\" is deprecated: Use new.".into()],
        })
    );
    let task = json(r#"{ "overrides": {} }"#);
    let schema = json(r##"{ "properties": { "a": { "$ref": "#/definitions/nope" } } }"##);
    assert_eq!(
        combine_options_for_executor(&task, &schema, None, None, false),
        Err(CombineError::Thrown {
            message: "Cannot resolve #/definitions/nope".into(),
            warnings: vec![],
        })
    );
    // JS throws a TypeError, whose message is V8's
    let schema = json(r#"{ "properties": { "a": null } }"#);
    assert!(matches!(
        combine_options_for_executor(&task, &schema, None, None, false),
        Err(CombineError::Unmirrored(_))
    ));
}
