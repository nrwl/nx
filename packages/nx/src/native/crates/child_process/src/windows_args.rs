//! The command line and env block `CreateProcessW` takes, kept off `cfg(windows)`
//! so their tests run everywhere

use std::collections::HashMap;
use std::io;

/// std's `Command` quoting of one argument. libuv also quotes an argument
/// holding `"`; the child parses both alike.
pub(super) fn append_arg(line: &mut String, arg: &str, force_quotes: bool) {
    let quote = force_quotes || arg.is_empty() || arg.contains([' ', '\t']);
    if quote {
        line.push('"');
    }
    let mut backslashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
        } else {
            if c == '"' {
                line.extend(std::iter::repeat_n('\\', backslashes + 1));
            }
            backslashes = 0;
        }
        line.push(c);
    }
    if quote {
        line.extend(std::iter::repeat_n('\\', backslashes));
        line.push('"');
    }
}

/// Sorted without regard to case, as `CreateProcessW` wants it
pub(super) fn env_block(env: &HashMap<String, String>) -> io::Result<Vec<u16>> {
    let mut entries: Vec<_> = env.iter().collect();
    entries.sort_by_cached_key(|(key, _)| upcase_units(key));
    let mut block = vec![];
    for (key, value) in entries {
        // `=C:` and its like start with `=`
        let name = key.strip_prefix('=').unwrap_or(key);
        if key.is_empty() || name.contains('=') || key.contains('\0') || value.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("the env variable {key:?} cannot be passed on"),
            ));
        }
        block.extend(key.encode_utf16());
        block.push(u16::from(b'='));
        block.extend(value.encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

/// libuv's `required_vars`, which `make_program_env` copies from nx's own env
/// into a child's env that lacks them
const REQUIRED_VARS: [&str; 11] = [
    "HOMEDRIVE",
    "HOMEPATH",
    "LOGONSERVER",
    "PATH",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "USERDOMAIN",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
];

pub(super) fn with_required_vars(
    env: &HashMap<String, String>,
    parent: impl Fn(&str) -> Option<String>,
) -> HashMap<String, String> {
    let mut env = env.clone();
    for name in REQUIRED_VARS {
        if !env.keys().any(|key| key.eq_ignore_ascii_case(name))
            && let Some(value) = parent(name)
        {
            env.insert(name.to_string(), value);
        }
    }
    env
}

/// Windows folds case one UTF-16 unit at a time, so `ß` stays `ß`, not `SS`
fn upcase_units(key: &str) -> Vec<u16> {
    key.encode_utf16()
        .map(|unit| {
            let mut upper = char::from_u32(u32::from(unit)).map(char::to_uppercase);
            match upper.as_mut().map(|u| (u.next(), u.next())) {
                Some((Some(c), None)) => u16::try_from(u32::from(c)).unwrap_or(unit),
                _ => unit,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_as_std_does() {
        let quoted = |arg, force| {
            let mut line = String::new();
            append_arg(&mut line, arg, force);
            line
        };
        assert_eq!(quoted("plain", false), "plain");
        assert_eq!(quoted("plain", true), "\"plain\"");
        assert_eq!(quoted("", false), "\"\"");
        assert_eq!(quoted("a b", false), "\"a b\"");
        assert_eq!(quoted("a\tb", false), "\"a\tb\"");
        assert_eq!(quoted("a\"b", false), "a\\\"b");
        assert_eq!(quoted("C:\\a b\\", false), "\"C:\\a b\\\\\"");
        assert_eq!(quoted("a\\\\\"b", false), "a\\\\\\\\\\\"b");
    }

    #[test]
    fn sorts_the_env_block_as_windows_folds_case() {
        let env = HashMap::from([
            ("_X".to_string(), "3".to_string()),
            ("B".to_string(), "2".to_string()),
            ("a".to_string(), "1".to_string()),
            ("=C:".to_string(), "C:\\".to_string()),
            ("Äpfel".to_string(), "4".to_string()),
        ]);
        let block = String::from_utf16(&env_block(&env).unwrap()).unwrap();
        assert_eq!(block, "=C:=C:\\\0a=1\0B=2\0_X=3\0Äpfel=4\0\0");
        let folded = HashMap::from([
            ("ß".to_string(), "1".to_string()),
            ("ST".to_string(), "2".to_string()),
        ]);
        let block = String::from_utf16(&env_block(&folded).unwrap()).unwrap();
        assert_eq!(block, "ST=2\0ß=1\0\0");
        assert_eq!(env_block(&HashMap::new()).unwrap(), [0, 0]);
        let bad = HashMap::from([("A=B".to_string(), String::new())]);
        assert!(env_block(&bad).is_err());
    }

    #[test]
    fn fills_in_the_vars_libuv_requires_from_nx_s_env() {
        let env = HashMap::from([
            ("Path".to_string(), "C:\\bin".to_string()),
            ("A".to_string(), "1".to_string()),
        ]);
        let parent = |name: &str| match name {
            "PATH" => Some("C:\\other".to_string()),
            "SYSTEMROOT" => Some("C:\\Windows".to_string()),
            _ => None,
        };
        assert_eq!(
            with_required_vars(&env, parent),
            HashMap::from([
                ("Path".to_string(), "C:\\bin".to_string()),
                ("A".to_string(), "1".to_string()),
                ("SYSTEMROOT".to_string(), "C:\\Windows".to_string()),
            ])
        );
    }
}
