use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::path::Path;

use super::nx_json::NxJsonConfiguration;
use super::project::OptionalRootProjectConfiguration;

/// Typed `number` fields write whole numbers as `3.0`; JS reads both alike.
fn whole_numbers_as_integers(value: Value) -> Value {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && n.is_f64() => Value::from(f as i64),
            _ => Value::Number(n),
        },
        Value::Array(items) => {
            Value::Array(items.into_iter().map(whole_numbers_as_integers).collect())
        }
        Value::Object(entries) => Value::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key, whole_numbers_as_integers(value)))
                .collect(),
        ),
        value => value,
    }
}

fn assert_round_trips<T: DeserializeOwned + Serialize>(file: &Path) {
    let text = std::fs::read_to_string(file)
        .unwrap_or_else(|e| panic!("{} cannot be read: {e}", file.display()));
    let value: Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("{} is not strict JSON: {e}", file.display()));
    let typed: T = serde_json::from_value(value.clone())
        .unwrap_or_else(|e| panic!("{} does not read: {e}", file.display()));
    assert_eq!(
        whole_numbers_as_integers(serde_json::to_value(typed).unwrap()),
        whole_numbers_as_integers(value),
        "{} does not round-trip",
        file.display()
    );
}

/// What users write is the real test of the types: the nx.json and every
/// project.json in this repo reads and writes back unchanged. The benchmarks'
/// generated ones are left out: `.nxignore` keeps them from the task's hash.
#[test]
fn every_config_file_in_this_repo_round_trips() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../../..");
    assert_round_trips::<NxJsonConfiguration>(&root.join("nx.json"));
    let listed = std::process::Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["ls-files", "*project.json", ":!benchmarks/packages"])
        .output()
        .unwrap();
    let files: Vec<_> = String::from_utf8(listed.stdout)
        .unwrap()
        .lines()
        .filter(|f| f.ends_with("/project.json") || *f == "project.json")
        .map(|f| root.join(f))
        .collect();
    assert!(
        files.len() > 100,
        "found only {} project.json files",
        files.len()
    );
    for file in files {
        assert_round_trips::<OptionalRootProjectConfiguration>(&file);
    }
}
