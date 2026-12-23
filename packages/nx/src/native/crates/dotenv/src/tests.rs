use std::collections::HashMap;
use std::path::Path;

use super::*;
use crate::files::apply;
use nx_js_value::OBJECT_PROTOTYPE;

fn entries(obj: &JsObject) -> Vec<(String, String)> {
    obj.entries().map(|(k, v)| (k, v.to_string())).collect()
}

fn pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn sorted(env: HashMap<String, String>) -> Vec<(String, String)> {
    let mut env: Vec<_> = env.into_iter().collect();
    env.sort();
    env
}

// The expected values below are what the npm packages return

#[test]
fn parses_as_dotenv_does() {
    let src = "\u{feff}export A=1\nB = \"x\\ny\" # c\nC='a #b'\nD: v\nE=\n'next'\n2=two\n1=one\nMULTI=\"a\r\nb\"\nA=again\n";
    assert_eq!(
        entries(&parse(src)),
        pairs(&[
            ("1", "one"),
            ("2", "two"),
            ("A", "again"),
            ("B", "x\ny"),
            ("C", "a #b"),
            ("D", "v"),
            ("E", "next"),
            ("MULTI", "a\nb"),
        ])
    );
}

#[test]
fn expands_as_dotenv_expand_does() {
    let src = "DEF=${Z:-d}\nALT=${SET:+alt}\nNOALT=${Z:+alt}\nESC=\\$SET\nQUOTE=x${SET}y\nNUL=${nullable}\nREF=$DEF-$ALT\nSET=file\nKEEP=$KEEP\n";
    let mut env: HashMap<String, String> =
        HashMap::from_iter(pairs(&[("SET", "[$']$$"), ("KEEP", ""), ("nul", "N")]));
    apply(&[parse(src)], &mut env).unwrap();
    assert_eq!(
        sorted(env),
        pairs(&[
            ("ALT", "alt"),
            ("DEF", "d"),
            ("ESC", "$SET"),
            ("KEEP", ""),
            ("NOALT", ""),
            ("NUL", "able"),
            ("QUOTE", "x[y]"),
            ("REF", "d-alt"),
            ("SET", "[$']$$"),
            ("nul", "N"),
        ])
    );
}

#[test]
fn a_value_dotenv_expand_never_finishes_fails() {
    let mut env: HashMap<String, String> = HashMap::from_iter(pairs(&[("SET", "$&")]));
    let error = apply(&[parse("AMP=$SET")], &mut env).unwrap_err();
    assert_eq!(
        error.to_string(),
        "Expanding AMP from its dotenv files never ends"
    );
}

#[test]
fn a_value_that_grows_past_what_js_holds_fails() {
    // dotenv-expand throws "Invalid string length" on each, as the value doubles
    for (env_value, file) in [(None, "A=$B\nB=x$`$B"), (Some("$&$'"), "AMP=$SET$SET")] {
        let mut env: HashMap<String, String> = env_value
            .map(|v| HashMap::from_iter(pairs(&[("SET", v)])))
            .unwrap_or_default();
        let error = apply(&[parse(file)], &mut env).unwrap_err();
        assert!(
            error
                .to_string()
                .ends_with("from its dotenv files never ends"),
            "{error}"
        );
    }
}

#[test]
fn a_vault_dotenv_would_decrypt_fails_the_load() {
    let dir = tempfile::tempdir().unwrap();
    let (first, second) = (dir.path().join(".env.build"), dir.path().join(".env"));
    std::fs::write(&first, "A=plain").unwrap();
    let key = HashMap::from_iter(pairs(&[(
        "DOTENV_KEY",
        "dotenv://:key_1@dotenvx.com/vault/.env.vault?environment=ci",
    )]));
    // dotenv checks the vault of the last file that exists
    std::fs::write(dir.path().join(".env.vault"), "DOTENV_VAULT_CI=x").unwrap();
    let mut env = HashMap::new();
    DotEnvFiles::new(&key)
        .load(&[first.clone(), second.clone()], &mut env)
        .unwrap();
    assert_eq!(sorted(env), pairs(&[("A", "plain")]));
    std::fs::write(dir.path().join(".env.build.vault"), "DOTENV_VAULT_CI=x").unwrap();
    let error = DotEnvFiles::new(&key)
        .load(&[first.clone(), second.clone()], &mut HashMap::new())
        .unwrap_err();
    assert!(
        error.to_string().starts_with("DOTENV_KEY is set and "),
        "{error}"
    );
    // Without the key dotenv reads the plain files
    let mut env = HashMap::new();
    DotEnvFiles::new(&HashMap::new())
        .load(std::slice::from_ref(&first), &mut env)
        .unwrap();
    assert_eq!(sorted(env), pairs(&[("A", "plain")]));
    // With both files there, only `.env`'s vault counts
    std::fs::write(&second, "B=plain").unwrap();
    std::fs::remove_file(dir.path().join(".env.vault")).unwrap();
    let mut env = HashMap::new();
    DotEnvFiles::new(&key)
        .load(&[first, second], &mut env)
        .unwrap();
    assert_eq!(sorted(env), pairs(&[("A", "plain"), ("B", "plain")]));
}

#[test]
fn loads_files_with_the_first_and_the_env_winning() {
    let dir = tempfile::tempdir().unwrap();
    let (first, second) = (dir.path().join(".env.build"), dir.path().join(".env"));
    std::fs::write(&first, "A=first\nB=$C").unwrap();
    std::fs::write(&second, "A=second\nC=from-second\nSET=file").unwrap();
    let mut env: HashMap<String, String> = HashMap::from_iter(pairs(&[("SET", "env")]));
    let missing = dir.path().join(".env.local");
    DotEnvFiles::default()
        .load(&[missing, first, second], &mut env)
        .unwrap();
    assert_eq!(
        sorted(env),
        pairs(&[
            ("A", "first"),
            ("B", "from-second"),
            ("C", "from-second"),
            ("SET", "env"),
        ])
    );
}

#[test]
fn recognizes_dotenv_names() {
    let names = [".env.e2e", ".env.e2e.local", ".e2e.env", ".e2e.local.env"];
    for name in ROOT_DOT_ENV_FILES.into_iter().chain(names) {
        assert!(is_dotenv_name(name), "{name}");
    }
    for name in ["env", ".envrc", "..env", "e2e.env", ".e2e", ".env-e2e"] {
        assert!(!is_dotenv_name(name), "{name}");
    }
}

#[test]
fn reads_a_file_again_once_it_changes() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(".env");
    let mut files = DotEnvFiles::default();
    let load = |files: &mut DotEnvFiles| {
        let mut env = HashMap::new();
        files.load(std::slice::from_ref(&file), &mut env).unwrap();
        env.remove("A")
    };
    std::fs::write(&file, "A=1").unwrap();
    assert_eq!(load(&mut files).as_deref(), Some("1"));
    std::fs::write(&file, "A=22").unwrap();
    assert_eq!(load(&mut files).as_deref(), Some("22"));
}

#[test]
fn unloads_only_values_the_file_sets() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(".env");
    std::fs::write(&file, "A=1\nB=2\nC=$A").unwrap();
    let mut env: HashMap<String, String> = HashMap::from_iter(pairs(&[
        ("A", "1"),
        ("B", "changed"),
        ("C", "1"),
        ("D", "4"),
    ]));
    DotEnvFiles::default().unload(&file, &mut env).unwrap();
    assert_eq!(sorted(env), pairs(&[("B", "changed"), ("D", "4")]));
}

/// `loadEnvVarsFile`: JS throws only for a file it finds missing
#[cfg(unix)]
#[test]
fn fails_on_an_env_file_as_node_does() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("file");
    std::fs::write(&file, "A=1").unwrap();
    let load = |path: &Path| {
        let mut files = DotEnvFiles::default();
        let mut env = HashMap::new();
        files
            .unload(path, &mut env)
            .and_then(|()| files.load_file(path, &mut env))
            .map(|()| sorted(env))
            .map_err(|e| e.to_string())
    };
    let missing = dir.path().join("missing");
    assert_eq!(
        load(&missing),
        Err(format!(
            "Cannot open {}: {}",
            missing.display(),
            std::fs::read(&missing).unwrap_err()
        ))
    );
    let through = file.join("x");
    assert_eq!(
        load(&through),
        Err(format!(
            "Cannot open {}: {}",
            through.display(),
            std::fs::read(&through).unwrap_err()
        ))
    );
    // dotenv parses nothing from what it cannot read
    assert_eq!(load(dir.path()), Ok(vec![]));
    assert_eq!(load(&file), Ok(pairs(&[("A", "1")])));
    // Root reads through permissions, so these check nothing as root
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path, mode| {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap()
    };
    mode(&file, 0o000);
    if std::fs::read(&file).is_err() {
        assert_eq!(load(&file), Ok(vec![]));
    }
    mode(&file, 0o644);
    let blocked = dir.path().join("blocked");
    std::fs::create_dir(&blocked).unwrap();
    let inside = blocked.join("f");
    std::fs::write(&inside, "A=1").unwrap();
    mode(&blocked, 0o000);
    // Restored even when an assert fails, so the temp dir can be removed
    struct Restore<'a>(&'a Path);
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(self.0, std::fs::Permissions::from_mode(0o755));
        }
    }
    let _restore = Restore(&blocked);
    if std::fs::metadata(&inside).is_err() {
        assert_eq!(
            load(&inside),
            Err(format!(
                "Cannot stat {}: {}",
                inside.display(),
                std::fs::metadata(&inside).unwrap_err()
            ))
        );
    }
}

/// Replays the npm packages' results for random files, from
/// `fixtures/gen-corpus.js`: `fixtures/corpus.json`, which
/// `parity-corpora.spec.ts` keeps in step with JS, or `DOTENV_CORPUS`
#[test]
fn matches_the_npm_packages_on_a_corpus() {
    let path = std::env::var("DOTENV_CORPUS")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/corpus.json").into());
    let corpus: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let base: HashMap<String, String> = serde_json::from_value(corpus["base"].clone()).unwrap();
    let mut failures = 0;
    for case in corpus["cases"].as_array().unwrap() {
        let files: Vec<String> = serde_json::from_value(case["files"].clone()).unwrap();
        let parse_expected: Vec<(String, String)> =
            serde_json::from_value(case["parse"].clone()).unwrap();
        let parsed = parse(&files[0]);
        if entries(&parsed) != parse_expected {
            failures += 1;
            if failures < 10 {
                eprintln!(
                    "parse {:?}\n  got  {:?}\n  want {:?}",
                    files[0],
                    entries(&parsed),
                    parse_expected
                );
            }
            continue;
        }
        // Not replicated: JS finds these names on `Object.prototype`
        let inherited = |f: &String| OBJECT_PROTOTYPE.iter().any(|name| f.contains(name));
        if !case["error"].is_null() || files.iter().any(inherited) {
            continue;
        }
        let env_expected: Vec<(String, String)> =
            serde_json::from_value(case["env"].clone()).unwrap();
        let mut env = base.clone();
        apply(
            &files.iter().map(|f| parse(f)).collect::<Vec<_>>(),
            &mut env,
        )
        .unwrap();
        let env = sorted(env);
        if env != env_expected {
            failures += 1;
            if failures < 10 {
                eprintln!(
                    "expand {:?}\n  got  {:?}\n  want {:?}",
                    files, env, env_expected
                );
            }
        }
    }
    assert_eq!(failures, 0);
}
