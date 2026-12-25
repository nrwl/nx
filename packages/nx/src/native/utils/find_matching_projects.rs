use crate::native::glob::{NxGlobSet, build_glob_set};
use crate::native::project_graph::hashing::HashingProjectGraph;
use indexmap::IndexSet;
use napi::bindgen_prelude::External;
use regex::{Regex, RegexBuilder};
use std::sync::Arc;

/// The projects a pattern can select, in the order matches are reported.
pub trait MatchableProjects {
    fn names(&self) -> Vec<&str>;
    /// The stored name equal to `name`, borrowed from the projects.
    fn key(&self, name: &str) -> Option<&str>;

    fn contains(&self, name: &str) -> bool {
        self.key(name).is_some()
    }
    fn root(&self, name: &str) -> Option<&str>;
    fn tags(&self, name: &str) -> &[String];
}

impl MatchableProjects for HashingProjectGraph {
    fn names(&self) -> Vec<&str> {
        self.nodes.keys().map(String::as_str).collect()
    }

    fn key(&self, name: &str) -> Option<&str> {
        self.nodes.get_key_value(name).map(|(k, _)| k.as_str())
    }

    fn root(&self, name: &str) -> Option<&str> {
        self.nodes.get(name).map(|p| p.root.as_str())
    }

    fn tags(&self, name: &str) -> &[String] {
        self.nodes
            .get(name)
            .and_then(|p| p.tags.as_deref())
            .unwrap_or_default()
    }
}

struct ProjectPattern<'a> {
    exclude: bool,
    pattern_type: ProjectPatternType,
    value: &'a str,
}
enum ProjectPatternType {
    Name,
    Tag,
    Directory,
    Unlabeled,
}
impl ProjectPatternType {
    fn from_label(label: &str) -> Option<Self> {
        match label {
            "name" => Some(ProjectPatternType::Name),
            "tag" => Some(ProjectPatternType::Tag),
            "directory" => Some(ProjectPatternType::Directory),
            "unlabeled" => Some(ProjectPatternType::Unlabeled),
            _ => None,
        }
    }
}

/// Which rules a pattern is read by.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MatchRules {
    /// The task hasher's: a name matches exactly or as a glob, and a leading
    /// exclusion starts from an empty selection. `unmatchedProjectPatterns`
    /// reports patterns by these rules.
    Hasher,
    /// `findMatchingProjects` in utils/find-matching-projects.ts, which graph
    /// construction uses: an unlabeled name also matches whole words
    /// case-insensitively, a leading exclusion narrows every project, and
    /// empty and `nx-cloud:` patterns are skipped.
    TypeScript,
}

/// The projects `patterns` select. Matches keep the order they were first
/// selected in.
pub fn find_matching_projects<'a, P: MatchableProjects>(
    patterns: &[&str],
    projects: &'a P,
    rules: MatchRules,
) -> anyhow::Result<Vec<&'a str>> {
    let typescript = rules == MatchRules::TypeScript;
    if patterns.is_empty() || (typescript && patterns.iter().all(|p| p.is_empty())) {
        return Ok(vec![]);
    }

    let mut patterns = patterns.to_vec();
    if typescript && patterns[0].starts_with('!') {
        patterns.insert(0, "*");
    }

    let project_names = projects.names();
    let mut matched: IndexSet<&'a str> = IndexSet::new();

    for string_pattern in patterns {
        if typescript && (string_pattern.is_empty() || string_pattern.starts_with("nx-cloud:")) {
            continue;
        }
        if string_pattern != "*"
            && !string_pattern.starts_with('!')
            && let Some(name) = projects.key(string_pattern)
        {
            matched.insert(name);
            continue;
        }

        let pattern = parse_string_pattern(string_pattern, projects);
        if pattern.value == "*" {
            for name in &project_names {
                apply(&mut matched, name, pattern.exclude);
            }
            continue;
        }
        match pattern.pattern_type {
            ProjectPatternType::Name => add_matching_projects_by_name(
                &project_names,
                projects,
                &pattern,
                rules,
                &mut matched,
            ),
            ProjectPatternType::Tag => add_matching_projects_by_tag(
                &project_names,
                projects,
                &pattern,
                rules,
                &mut matched,
            ),
            ProjectPatternType::Directory => {
                add_matching_projects_by_directory(&project_names, projects, &pattern, &mut matched)
            }
            ProjectPatternType::Unlabeled => {
                let original_size = matched.len();
                add_matching_projects_by_name(
                    &project_names,
                    projects,
                    &pattern,
                    rules,
                    &mut matched,
                );
                if matched.len() != original_size {
                    continue;
                }
                add_matching_projects_by_directory(
                    &project_names,
                    projects,
                    &pattern,
                    &mut matched,
                );
            }
        }
    }

    Ok(matched.into_iter().collect())
}

/// The patterns that select no project when matched alone, as the task hasher
/// checks an `always` input. `!` patterns are skipped.
pub fn find_unmatched_patterns<'a>(
    patterns: &[&'a str],
    project_graph: &HashingProjectGraph,
) -> anyhow::Result<Vec<&'a str>> {
    let mut unmatched = vec![];
    for pattern in patterns.iter().filter(|p| !p.starts_with('!')) {
        if find_matching_projects(&[*pattern], project_graph, MatchRules::Hasher)?.is_empty() {
            unmatched.push(*pattern);
        }
    }
    Ok(unmatched)
}

#[napi]
pub fn unmatched_project_patterns(
    project_graph: &External<Arc<HashingProjectGraph>>,
    patterns: Vec<String>,
) -> anyhow::Result<Vec<String>> {
    let patterns: Vec<&str> = patterns.iter().map(String::as_str).collect();
    Ok(find_unmatched_patterns(&patterns, project_graph)?
        .into_iter()
        .map(String::from)
        .collect())
}

fn apply<'a>(matched: &mut IndexSet<&'a str>, name: &'a str, exclude: bool) {
    if exclude {
        matched.shift_remove(name);
    } else {
        matched.insert(name);
    }
}

fn parse_string_pattern<'a, P: MatchableProjects>(
    pattern: &'a str,
    projects: &P,
) -> ProjectPattern<'a> {
    let is_exclude = pattern.starts_with('!');
    let pattern = if is_exclude { &pattern[1..] } else { pattern };

    if projects.contains(pattern) {
        return ProjectPattern {
            exclude: is_exclude,
            pattern_type: ProjectPatternType::Name,
            value: pattern,
        };
    }
    let Some(separator) = pattern.find(':') else {
        return ProjectPattern {
            exclude: is_exclude,
            pattern_type: ProjectPatternType::Unlabeled,
            value: pattern,
        };
    };
    match ProjectPatternType::from_label(&pattern[..separator]) {
        Some(pattern_type) => ProjectPattern {
            exclude: is_exclude,
            pattern_type,
            value: &pattern[separator + 1..],
        },
        None => ProjectPattern {
            exclude: is_exclude,
            pattern_type: ProjectPatternType::Unlabeled,
            value: pattern,
        },
    }
}

fn add_matching_projects_by_name<'a, P: MatchableProjects>(
    project_names: &[&'a str],
    projects: &'a P,
    pattern: &ProjectPattern,
    rules: MatchRules,
    matched: &mut IndexSet<&'a str>,
) {
    if let Some(name) = projects.key(pattern.value) {
        apply(matched, name, pattern.exclude);
        return;
    }

    if rules == MatchRules::TypeScript && !is_glob_pattern(pattern.value) {
        let Ok(value) = RegexBuilder::new(&regex::escape(pattern.value))
            .case_insensitive(true)
            .build()
        else {
            return;
        };
        for name in project_names {
            if contains_as_word(name, &value) {
                apply(matched, name, pattern.exclude);
            }
        }
        return;
    }

    let glob = pattern_glob(pattern.value);
    for name in get_matching_strings(pattern.value, glob.as_deref(), project_names) {
        apply(matched, name, pattern.exclude);
    }
}

fn add_matching_projects_by_directory<'a, P: MatchableProjects>(
    project_names: &[&'a str],
    projects: &P,
    pattern: &ProjectPattern,
    matched: &mut IndexSet<&'a str>,
) {
    let glob = pattern_glob(pattern.value);
    for name in project_names {
        let Some(root) = projects.root(name) else {
            continue;
        };
        if !get_matching_strings(pattern.value, glob.as_deref(), &[root]).is_empty() {
            apply(matched, name, pattern.exclude);
        }
    }
}

fn add_matching_projects_by_tag<'a, P: MatchableProjects>(
    project_names: &[&'a str],
    projects: &P,
    pattern: &ProjectPattern,
    rules: MatchRules,
    matched: &mut IndexSet<&'a str>,
) {
    let glob = (rules == MatchRules::Hasher || is_glob_pattern(pattern.value))
        .then(|| pattern_glob(pattern.value))
        .flatten();
    for name in project_names {
        let tags = projects.tags(name);
        let selected = tags.iter().any(|tag| tag == pattern.value)
            || glob
                .as_deref()
                .is_some_and(|glob| tags.iter().any(|tag| glob.is_match(tag)));
        if selected {
            apply(matched, name, pattern.exclude);
        }
    }
}

/// `isGlobPattern` in utils/globs.ts.
fn is_glob_pattern(pattern: &str) -> bool {
    pattern
        .chars()
        .any(|c| matches!(c, '*' | '|' | '{' | '}' | '(' | ')' | '['))
}

/// Whether `value` matches in `name` with no letter, digit, `@` or `-` on
/// either side, so `foo` matches `foo_bar` but not `foo-e2e`.
fn contains_as_word(name: &str, value: &Regex) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '@' || c == '-';
    let mut start = 0;
    while let Some(found) = value.find_at(name, start) {
        let before = name[..found.start()].chars().next_back();
        let after = name[found.end()..].chars().next();
        if !before.is_some_and(is_word) && !after.is_some_and(is_word) {
            return true;
        }
        let Some(next) = name[found.start()..].chars().next() else {
            break;
        };
        start = found.start() + next.len_utf8();
    }
    false
}

/// A pattern that is not a valid glob (`tag:wip(`) still matches exactly.
fn pattern_glob(pattern: &str) -> Option<Arc<NxGlobSet>> {
    build_glob_set(&[pattern]).ok()
}

fn get_matching_strings<'a>(
    pattern: &str,
    glob: Option<&NxGlobSet>,
    items: &[&'a str],
) -> Vec<&'a str> {
    items
        .iter()
        .filter(|item| *item == &pattern || glob.is_some_and(|glob| glob.is_match(item)))
        .copied()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::project_graph::hashing::Project;
    use std::collections::HashMap;

    fn graph(projects: &[(&str, &str, &[&str])]) -> HashingProjectGraph {
        let nodes = projects
            .iter()
            .map(|(name, root, tags)| {
                let project = Project {
                    target_groups: None,
                    root: root.to_string(),
                    named_inputs: None,
                    tags: Some(tags.iter().map(|tag| tag.to_string()).collect()),
                    targets: HashMap::new(),
                };
                (name.to_string(), project)
            })
            .collect();
        HashingProjectGraph {
            nodes,
            dependencies: HashMap::new(),
            external_nodes: HashMap::new(),
        }
    }

    fn matching(patterns: &[&str], graph: &HashingProjectGraph) -> Vec<String> {
        matching_by(patterns, graph, MatchRules::TypeScript)
    }

    fn matching_by(
        patterns: &[&str],
        graph: &HashingProjectGraph,
        rules: MatchRules,
    ) -> Vec<String> {
        let mut found: Vec<String> = find_matching_projects(patterns, graph, rules)
            .unwrap()
            .into_iter()
            .map(String::from)
            .collect();
        found.sort();
        found
    }

    #[test]
    fn a_pattern_that_is_not_a_glob_matches_exactly() {
        let graph = graph(&[
            ("a", "libs/a", &["wip("]),
            ("b", "libs/b(", &[]),
            ("c", "libs/c", &["wip"]),
        ]);
        assert_eq!(matching(&["tag:wip("], &graph), ["a"]);
        assert_eq!(matching(&["directory:libs/b("], &graph), ["b"]);
        assert!(matching(&["name:a("], &graph).is_empty());
        assert!(matching(&["c("], &graph).is_empty());
    }

    #[test]
    fn an_unknown_prefix_is_part_of_the_pattern() {
        let graph = graph(&[
            ("dev.nx.maven:core", "maven/core", &[]),
            ("dev.nx.maven:plugin", "maven/plugin", &[]),
            (":gradle-lib", "gradle/lib", &[]),
            ("app", "apps/app", &[]),
        ]);
        assert_eq!(
            matching(&["dev.nx.maven:*"], &graph),
            ["dev.nx.maven:core", "dev.nx.maven:plugin"]
        );
        assert_eq!(
            matching(&["*", "!dev.nx.maven:*"], &graph),
            [":gradle-lib", "app"]
        );
        assert_eq!(matching(&[":gradle-*"], &graph), [":gradle-lib"]);
        assert!(matching(&["typo:app"], &graph).is_empty());
    }

    #[test]
    fn a_leading_exclusion_starts_from_every_project() {
        let graph = graph(&[("a", "libs/a", &[]), ("b", "libs/b", &["x"])]);
        assert_eq!(matching(&["!tag:x"], &graph), ["a"]);
    }

    #[test]
    fn an_unlabeled_name_matches_whole_words_only() {
        let graph = graph(&[
            ("foo", "libs/foo", &[]),
            ("foo_bar", "libs/foo_bar", &[]),
            ("foo-e2e", "apps/foo-e2e", &[]),
            ("Foo.Core", "libs/core", &[]),
        ]);
        assert_eq!(matching(&["foo"], &graph), ["foo"]);
        assert_eq!(matching(&["bar"], &graph), ["foo_bar"]);
        assert_eq!(matching(&["core"], &graph), ["Foo.Core"]);
    }

    #[test]
    fn the_hasher_matches_names_exactly_and_a_leading_exclusion_selects_nothing() {
        let graph = graph(&[
            ("@acme/shop-ui", "libs/shop-ui", &[]),
            ("shop-api", "apps/shop-api", &["x"]),
        ]);
        let hasher = |patterns: &[&str]| matching_by(patterns, &graph, MatchRules::Hasher);
        assert!(hasher(&["shop-ui"]).is_empty());
        assert!(hasher(&["Shop-API"]).is_empty());
        assert_eq!(hasher(&["shop-*"]), ["shop-api"]);
        assert!(hasher(&["!tag:x"]).is_empty());
        assert_eq!(
            find_unmatched_patterns(&["shop-ui", "shop-api"], &graph).unwrap(),
            ["shop-ui"]
        );
    }

    #[test]
    fn only_the_hasher_reads_a_tag_with_a_question_mark_as_a_glob() {
        let graph = graph(&[("a", "libs/a", &["v1"]), ("b", "libs/b", &["v?"])]);
        assert_eq!(
            matching_by(&["tag:v?"], &graph, MatchRules::Hasher),
            ["a", "b"]
        );
        assert_eq!(matching(&["tag:v?"], &graph), ["b"]);
    }

    #[test]
    fn skips_cross_workspace_and_empty_patterns() {
        let graph = graph(&[("a", "libs/a", &[])]);
        assert!(matching(&["nx-cloud:a"], &graph).is_empty());
        assert!(matching(&["", ""], &graph).is_empty());
    }
}
