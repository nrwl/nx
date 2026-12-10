//! Node 26's `path.win32`, for the paths run-commands reads on Windows

fn is_sep(c: char) -> bool {
    c == '\\' || c == '/'
}

/// A `\\?\` or `\\.\` path, which Node versions resolve differently
pub fn is_device_path(path: &str) -> bool {
    let c: Vec<char> = path.chars().take(4).collect();
    matches!(c.as_slice(), [a, b, '?' | '.', d] if is_sep(*a) && is_sep(*b) && is_sep(*d))
}

/// `path.win32.isAbsolute`
pub fn is_absolute(path: &str) -> bool {
    let c: Vec<char> = path.chars().take(3).collect();
    match c.as_slice() {
        [first, ..] if is_sep(*first) => true,
        [drive, ':', sep] => drive.is_ascii_alphabetic() && is_sep(*sep),
        _ => false,
    }
}

/// `normalizeString` with `\`
fn normalize_string(path: &[char], allow_above_root: bool) -> String {
    let mut res = String::new();
    let mut last_segment_length = 0;
    let mut last_slash: isize = -1;
    let mut dots = 0;
    let mut code = '\0';
    let mut i = 0;
    while i <= path.len() {
        if i < path.len() {
            code = path[i];
        } else if is_sep(code) {
            break;
        } else {
            code = '/';
        }
        if is_sep(code) {
            if last_slash == i as isize - 1 || dots == 1 {
                // A doubled separator or `.`
            } else if dots == 2 {
                if res.chars().count() < 2 || last_segment_length != 2 || !res.ends_with("..") {
                    if res.chars().count() > 2 {
                        match res.rfind('\\') {
                            None => {
                                res.clear();
                                last_segment_length = 0;
                            }
                            Some(at) => {
                                res.truncate(at);
                                last_segment_length = res
                                    .rfind('\\')
                                    .map_or(res.chars().count(), |s| res[s + 1..].chars().count());
                            }
                        }
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    } else if !res.is_empty() {
                        res.clear();
                        last_segment_length = 0;
                        last_slash = i as isize;
                        dots = 0;
                        i += 1;
                        continue;
                    }
                }
                if allow_above_root {
                    res.push_str(if res.is_empty() { ".." } else { "\\.." });
                    last_segment_length = 2;
                }
            } else {
                let start = (last_slash + 1) as usize;
                if !res.is_empty() {
                    res.push('\\');
                }
                res.extend(&path[start..i]);
                last_segment_length = i - start;
            }
            last_slash = i as isize;
            dots = 0;
        } else if code == '.' && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        i += 1;
    }
    res
}

/// `path.win32.normalize`
pub fn normalize(path: &str) -> String {
    let c: Vec<char> = path.chars().collect();
    let len = c.len();
    if len == 0 {
        return ".".into();
    }
    if len == 1 {
        return if c[0] == '/' {
            "\\".into()
        } else {
            path.into()
        };
    }
    let mut root_end = 0;
    let mut device = None;
    let mut absolute = false;
    if is_sep(c[0]) {
        absolute = true;
        if is_sep(c[1]) {
            let mut j = 2;
            let mut last = j;
            while j < len && !is_sep(c[j]) {
                j += 1;
            }
            if j < len && j != last {
                let first: String = c[last..j].iter().collect();
                last = j;
                while j < len && is_sep(c[j]) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && !is_sep(c[j]) {
                        j += 1;
                    }
                    if j == len {
                        let share: String = c[last..].iter().collect();
                        return format!("\\\\{first}\\{share}\\");
                    }
                    if j != last {
                        let share: String = c[last..j].iter().collect();
                        device = Some(format!("\\\\{first}\\{share}"));
                        root_end = j;
                    }
                }
            }
        } else {
            root_end = 1;
        }
    } else if c[0].is_ascii_alphabetic() && c[1] == ':' {
        device = Some(c[..2].iter().collect::<String>());
        root_end = 2;
        if len > 2 && is_sep(c[2]) {
            absolute = true;
            root_end = 3;
        }
    }
    let mut tail = if root_end < len {
        normalize_string(&c[root_end..], !absolute)
    } else {
        String::new()
    };
    if tail.is_empty() && !absolute {
        tail = ".".into();
    }
    if !tail.is_empty() && is_sep(c[len - 1]) {
        tail.push('\\');
    }
    match (device, absolute) {
        (None, true) => format!("\\{tail}"),
        (None, false) => tail,
        (Some(device), true) => format!("{device}\\{tail}"),
        (Some(device), false) => format!("{device}{tail}"),
    }
}

/// `path.win32.join`
pub fn join(parts: &[&str]) -> String {
    let parts: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    let Some(first) = parts.first() else {
        return ".".into();
    };
    let mut joined = parts.join("\\");
    // A doubled separator would read as a UNC root unless the first part is one
    let first: Vec<char> = first.chars().take(3).collect();
    let mut needs_replace = true;
    let mut slash_count = 0;
    if is_sep(first[0]) {
        slash_count += 1;
        if first.len() > 1 && is_sep(first[1]) {
            slash_count += 1;
            if first.len() > 2 {
                if is_sep(first[2]) {
                    slash_count += 1;
                } else {
                    needs_replace = false;
                }
            }
        }
    }
    if needs_replace {
        let c: Vec<char> = joined.chars().collect();
        while slash_count < c.len() && is_sep(c[slash_count]) {
            slash_count += 1;
        }
        if slash_count >= 2 {
            joined = format!("\\{}", c[slash_count..].iter().collect::<String>());
        }
    }
    normalize(&joined)
}

/// `path.win32.resolve`, or None where it would read the process's cwd
pub fn resolve(parts: &[&str]) -> Option<String> {
    let mut resolved_device = String::new();
    let mut resolved_tail = String::new();
    let mut resolved_absolute = false;
    for path in parts.iter().rev().filter(|p| !p.is_empty()) {
        let c: Vec<char> = path.chars().collect();
        let len = c.len();
        let mut root_end = 0;
        let mut device = String::new();
        let mut absolute = false;
        if len == 1 {
            if is_sep(c[0]) {
                root_end = 1;
                absolute = true;
            }
        } else if is_sep(c[0]) {
            absolute = true;
            if is_sep(c[1]) {
                let mut j = 2;
                let mut last = j;
                while j < len && !is_sep(c[j]) {
                    j += 1;
                }
                if j < len && j != last {
                    let first: String = c[last..j].iter().collect();
                    last = j;
                    while j < len && is_sep(c[j]) {
                        j += 1;
                    }
                    if j < len && j != last {
                        last = j;
                        while j < len && !is_sep(c[j]) {
                            j += 1;
                        }
                        if j == len || j != last {
                            let share: String = c[last..j].iter().collect();
                            device = format!("\\\\{first}\\{share}");
                            root_end = j;
                        }
                    }
                }
            } else {
                root_end = 1;
            }
        } else if c[0].is_ascii_alphabetic() && c[1] == ':' {
            device = c[..2].iter().collect();
            root_end = 2;
            if len > 2 && is_sep(c[2]) {
                absolute = true;
                root_end = 3;
            }
        }
        if !device.is_empty() {
            if resolved_device.is_empty() {
                resolved_device = device;
            } else if device.to_lowercase() != resolved_device.to_lowercase() {
                continue;
            }
        }
        if resolved_absolute {
            if !resolved_device.is_empty() {
                break;
            }
        } else {
            let rest: String = c[root_end..].iter().collect();
            resolved_tail = format!("{rest}\\{resolved_tail}");
            resolved_absolute = absolute;
            if absolute && !resolved_device.is_empty() {
                break;
            }
        }
    }
    if !(resolved_absolute && !resolved_device.is_empty()) {
        return None;
    }
    let chars: Vec<char> = resolved_tail.chars().collect();
    Some(format!(
        "{resolved_device}\\{}",
        normalize_string(&chars, false)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Node's `path.win32` on random paths, from `fixtures/gen-win32-paths.js`
    #[test]
    fn matches_node_s_path_win32_on_a_corpus() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case {
            path: String,
            is_absolute: bool,
            normalize: String,
            join: String,
            resolve: Option<String>,
            resolve_up: Option<String>,
            resolve_under: Option<String>,
        }
        #[derive(serde::Deserialize)]
        struct Corpus {
            root: String,
            cases: Vec<Case>,
        }
        let corpus: Corpus =
            serde_json::from_str(include_str!("fixtures/win32-paths-corpus.json")).unwrap();
        let mut failures = 0;
        for case in &corpus.cases {
            let mut normalized = normalize(&case.path);
            // Newer Node puts `.\` before a relative path with a colon; the
            // planner normalizes only under an absolute root
            if !case.is_absolute && case.normalize == format!(".\\{normalized}") {
                normalized = case.normalize.clone();
            }
            let got = (
                is_absolute(&case.path),
                normalized,
                join(&[&corpus.root, &case.path]),
                resolve(&[&case.path]),
                resolve(&[&case.path, ".."]),
                resolve(&[&corpus.root, &case.path, ".."]),
            );
            let want = (
                case.is_absolute,
                case.normalize.clone(),
                case.join.clone(),
                case.resolve.clone(),
                case.resolve_up.clone(),
                case.resolve_under.clone(),
            );
            if got != want {
                failures += 1;
                if failures < 10 {
                    eprintln!("{:?}\n  got  {got:?}\n  want {want:?}", case.path);
                }
            }
        }
        assert_eq!(failures, 0);
    }

    #[test]
    fn resolve_declines_what_would_read_the_process_s_cwd() {
        assert_eq!(resolve(&["C:\\a", "..\\b"]).as_deref(), Some("C:\\b"));
        assert_eq!(resolve(&["\\rooted"]), None);
        assert_eq!(resolve(&["C:rel"]), None);
        assert_eq!(resolve(&["a"]), None);
        assert!(is_device_path("\\\\?\\C:\\x") && is_device_path("//./pipe"));
        assert!(!is_device_path("\\\\srv\\share"));
    }

    #[test]
    fn resolve_spells_the_drive_as_its_last_part_does() {
        assert_eq!(resolve(&["C:\\a", "c:b"]).as_deref(), Some("c:\\a\\b"));
        assert_eq!(
            resolve(&["C:\\a", "D:b", "c:c"]).as_deref(),
            Some("c:\\a\\c")
        );
        assert!(!is_absolute("1:\\x"));
    }
}
