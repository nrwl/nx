//! `splitTargetFromNodes` of `utils/split-target.ts`, without its warning.

use super::Context;

/// `[project, target?, configuration?]`
type Match = Vec<String>;

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `splitByColons`: a double-quoted part keeps its colons and loses its quotes
fn split_by_colons(s: &str) -> Vec<String> {
    let mut parts = vec![];
    let mut current = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        match c {
            ':' => parts.push(std::mem::take(&mut current)),
            '"' => current.extend(chars.by_ref().take_while(|c| *c != '"')),
            c => current.push(c),
        }
    }
    parts.push(current);
    parts
}

/// The target, and the configuration after it, that `segments` spell on `project`
fn target_matches(cx: &Context, project: &str, segments: &[String], matches: &mut Vec<Match>) {
    let Some(node) = cx.graph.nodes.get(project) else {
        return;
    };
    for end in 1..=segments.len() {
        let target = segments[..end].join(":");
        if !node.targets.contains_key(&target) {
            continue;
        }
        if end == segments.len() {
            matches.push(vec![project.to_string(), target]);
            continue;
        }
        let configuration = segments[end..].join(":");
        if cx.has_configuration_key(project, &target, &configuration) {
            matches.push(vec![project.to_string(), target, configuration]);
        }
    }
}

fn all_matches(cx: &Context, segments: &[String], current_project: &str) -> Vec<Match> {
    let mut matches = vec![];
    if !current_project.is_empty() {
        target_matches(cx, current_project, segments, &mut matches);
    }
    for end in 1..=segments.len() {
        let project = segments[..end].join(":");
        if !cx.graph.nodes.contains_key(&project) {
            continue;
        }
        if end == segments.len() {
            matches.push(vec![project]);
        } else {
            target_matches(cx, &project, &segments[end..], &mut matches);
        }
    }
    matches
}

/// A target of the current project first, then the longest project, target
/// and configuration; the first of equals
fn best_match(matches: Vec<Match>, current_project: &str) -> Match {
    let rank = |m: &Match| {
        let len = |i: usize| m.get(i).map_or(0, |s| utf16_len(s));
        (
            !current_project.is_empty() && m[0] == current_project,
            len(0),
            len(1),
            len(2),
        )
    };
    let mut matches = matches.into_iter();
    let mut best = matches.next().expect("called with a match");
    for candidate in matches {
        if rank(&candidate) > rank(&best) {
            best = candidate;
        }
    }
    best
}

pub(super) fn split_target(cx: &Context, s: &str, current_project: &str) -> Result<Match, String> {
    let segments = split_by_colons(s);
    let matches = all_matches(cx, &segments, current_project);
    if !matches.is_empty() {
        return Ok(best_match(matches, current_project));
    }

    // A colon that opens the string separates nothing
    let separator = match s.find(':') {
        Some(0) => s[1..].find(':'),
        other => other,
    };
    if separator.is_none() {
        return Ok(vec![s.to_string()]);
    }

    let mut project = segments[0].clone();
    let mut remaining = &segments[1..];
    // A leading colon leaves an empty first part: take the longest known
    // project name that starts with one, such as `:utils:common`
    if project.is_empty() && !remaining.is_empty() {
        let absorbed = (1..remaining.len())
            .rev()
            .find(|k| {
                cx.graph
                    .nodes
                    .contains_key(&format!(":{}", remaining[..*k].join(":")))
            })
            .unwrap_or(1);
        project = format!(":{}", remaining[..absorbed].join(":"));
        remaining = &remaining[absorbed..];
    }
    // JS crashes here with a TypeError, so only the wording differs
    let Some(configuration) = remaining.last() else {
        return Err(format!("Cannot read the project and target of \"{s}\""));
    };
    let units: Vec<u16> = s.encode_utf16().collect();
    let kept = units.len().saturating_sub(utf16_len(configuration) + 1);
    let rest = String::from_utf16_lossy(&units[..kept]);
    let rest_matches = all_matches(cx, &split_by_colons(&rest), current_project);
    if !rest_matches.is_empty() {
        let mut best = best_match(rest_matches, current_project);
        if best.len() == 2 {
            best.push(configuration.clone());
            return Ok(best);
        }
    }

    let mut split = vec![project.clone()];
    let targets = cx.graph.nodes.get(&project).map(|node| &node.targets);
    let joint = (1..=remaining.len()).rev().find(|end| {
        targets.is_some_and(|targets| targets.contains_key(&remaining[..*end].join(":")))
    });
    match joint {
        Some(end) => {
            split.push(remaining[..end].join(":"));
            let configuration = remaining[end..].join(":");
            if !configuration.is_empty() {
                split.push(configuration);
            }
        }
        None => split.extend(remaining.iter().cloned()),
    }
    Ok(split)
}
