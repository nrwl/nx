use super::*;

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

/// Replays `DOTENV_CORPUS`, which records the npm packages' results for random files
#[test]
#[ignore]
fn matches_the_npm_packages_on_a_corpus() {
    let path = std::env::var("DOTENV_CORPUS").expect("DOTENV_CORPUS");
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
        // JS finds `$__proto__` on `Object.prototype`
        if !case["error"].is_null() || files.iter().any(|f| f.contains("__proto__")) {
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
