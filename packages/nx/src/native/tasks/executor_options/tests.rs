use super::*;

fn options(input: &str, verbose: bool) -> Result<String, String> {
    run_commands_options(input, verbose).map(|o| JsValue::Object(o).stringify())
}

#[test]
fn the_schema_uses_only_the_keywords_read_here() {
    const READ: [&str; 9] = [
        "type",
        "properties",
        "additionalProperties",
        "oneOf",
        "items",
        "required",
        "default",
        "$default",
        "enum",
    ];
    const ANNOTATIONS: [&str; 9] = [
        "version",
        "title",
        "description",
        "cli",
        "outputCapture",
        "presets",
        "examplesFile",
        "hidden",
        "x-priority",
    ];
    fn check(schema: &JsValue, path: &str) {
        let schema = schema.as_object().unwrap_or_else(|| panic!("{path}"));
        for (key, value) in schema.entries() {
            let at = format!("{path}/{key}");
            assert!(
                READ.contains(&key.as_str()) || ANNOTATIONS.contains(&key.as_str()),
                "{at}"
            );
            match key.as_str() {
                "type" => assert!(
                    ["string", "boolean", "array", "object"]
                        .contains(&value.as_str().unwrap_or("")),
                    "{at}"
                ),
                "$default" => {
                    assert_eq!(field(value, "$source"), Some(&json_str("unparsed")), "{at}")
                }
                "properties" => {
                    for (name, property) in value.as_object().unwrap().entries() {
                        check(property, &format!("{at}/{name}"));
                    }
                }
                "items" | "additionalProperties" if value.as_object().is_some() => {
                    check(value, &at)
                }
                "oneOf" => {
                    for (i, rule) in value.as_array().unwrap().iter().enumerate() {
                        check(rule, &format!("{at}/{i}"));
                    }
                }
                _ => {}
            }
        }
    }
    check(&RUN_COMMANDS_SCHEMA, "");
}

fn json_str(s: &str) -> JsValue {
    JsValue::String(s.into())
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
    for input in [
        r#"{ "overrides": { "constructor": "x" }, "options": { "command": "a" } }"#,
        r#"{ "overrides": { "has-own-property": "x" }, "options": { "command": "a" } }"#,
        r#"{ "overrides": {}, "options": { "command": "a", "env": { "toString": "x" } } }"#,
        r#"{ "overrides": {}, "options": { "command": "a", "_": "pq" } }"#,
        r#"{ "overrides": {}, "options": { "command": "a", "_": { "length": 1 } } }"#,
        r#"{ "overrides": {}, "options": "a" }"#,
        r#"{ "overrides": {}, "configuration": "c", "configurations": { "c": "a" } }"#,
        r#"{ "overrides": {}, "configuration": "c", "configurations": ["a"] }"#,
    ] {
        assert!(options(input, false).is_err(), "{input}");
    }
    // Falsy, as JS tests them
    let input = r#"{ "overrides": { "_": 0 }, "options": { "command": "a" }, "configuration": "", "configurations": { "": { "cwd": 1 } } }"#;
    assert_eq!(
        options(input, false),
        Ok(r#"{"command":"a","__unparsed__":[],"parallel":true,"color":false,"forwardAllArgs":true}"#.into())
    );
}

/// Replays `RUN_COMMANDS_OPTIONS_CORPUS`, `combineOptionsForExecutor`'s results
/// for random input, from `fixtures/gen-corpus.js`
#[test]
#[ignore]
fn matches_combine_options_for_executor_on_a_corpus() {
    let path = std::env::var("RUN_COMMANDS_OPTIONS_CORPUS").expect("RUN_COMMANDS_OPTIONS_CORPUS");
    let corpus: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut failures = 0;
    for case in corpus.as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let got = run_commands_options(input, case["verbose"].as_bool().unwrap())
            .map(|o| JsValue::Object(o).stringify());
        let want = match case["ok"].as_str() {
            Some(ok) => Ok(ok.to_string()),
            None => Err(case["error"].as_str().unwrap().to_string()),
        };
        if got != want {
            failures += 1;
            if failures < 10 {
                eprintln!("{input}\n  got  {got:?}\n  want {want:?}");
            }
        }
    }
    assert_eq!(failures, 0);
}
