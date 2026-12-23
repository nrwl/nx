use crate::native::glob::{NxGlobSet, build_glob_set};
use crate::native::project_graph::hashing::{HashingProjectGraph, Project};
use indexmap::{IndexMap, IndexSet};
use napi::bindgen_prelude::External;
use std::sync::Arc;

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

// Find matching project names given a list of potential project names or globs
pub fn find_matching_projects<'a>(
    patterns: &[&'a str],
    project_graph: &'a HashingProjectGraph,
) -> anyhow::Result<Vec<&'a str>> {
    matching_projects(patterns, project_graph, false)
}

/// All of `findMatchingProjects`: a leading exclude starts from every project,
/// and a name that is no glob matches as a whole word of a project's name.
pub fn find_matching_projects_like_js<'a>(
    patterns: &[&'a str],
    project_graph: &'a HashingProjectGraph,
) -> anyhow::Result<Vec<&'a str>> {
    matching_projects(patterns, project_graph, true)
}

fn matching_projects<'a>(
    patterns: &[&'a str],
    project_graph: &'a HashingProjectGraph,
    like_js: bool,
) -> anyhow::Result<Vec<&'a str>> {
    if patterns.is_empty() || (like_js && patterns.iter().all(|p| p.is_empty())) {
        return Ok(vec![]);
    }
    let leading_exclude = like_js && patterns[0].starts_with('!');
    let patterns = leading_exclude
        .then_some("*")
        .into_iter()
        .chain(patterns.iter().copied())
        .filter(|p| !like_js || !(p.is_empty() || p.starts_with("nx-cloud:")));

    // Ordered as JS's `Set`, so the matches come out in the order JS gives
    let mut matched_projects: IndexSet<&str> = IndexSet::new();

    let project_names = project_graph
        .nodes
        .keys()
        .map(|k| k.as_str())
        .collect::<Vec<_>>();

    for pattern in patterns {
        let pattern = parse_string_pattern(pattern, &project_graph.nodes);
        if pattern.value == "*" {
            for project_name in &project_names {
                if pattern.exclude {
                    matched_projects.shift_remove(project_name);
                } else {
                    matched_projects.insert(project_name);
                }
            }
            continue;
        }
        let projects = &project_graph.nodes;
        match pattern.pattern_type {
            ProjectPatternType::Name => add_matching_projects_by_name(
                &project_names,
                projects,
                &pattern,
                &mut matched_projects,
                like_js,
            )?,
            ProjectPatternType::Tag => add_matching_projects_by_tag(
                &project_names,
                projects,
                &pattern,
                &mut matched_projects,
            )?,

            ProjectPatternType::Directory => add_matching_projects_by_directory(
                &project_names,
                projects,
                &pattern,
                &mut matched_projects,
            )?,
            // we can waterfall through the different types until we find a match
            _ => {
                // The size of the selected and excluded projects set, before we
                // start updating it with this pattern. If the size changes, we
                // know we found a match and can skip the other types.
                let original_size = matched_projects.len();
                add_matching_projects_by_name(
                    &project_names,
                    projects,
                    &pattern,
                    &mut matched_projects,
                    like_js,
                )?;
                if matched_projects.len() != original_size {
                    // There was some match by name, don't check other types
                    continue;
                }

                add_matching_projects_by_directory(
                    &project_names,
                    projects,
                    &pattern,
                    &mut matched_projects,
                )?;
                if matched_projects.len() != original_size {
                    // There was some match by directory, don't check other types
                    // Note - this doesn't do anything currently, but preps for future
                    // types
                    continue;
                }
            }
        }
    }

    Ok(matched_projects.iter().copied().collect())
}

/// The patterns that select no project when matched alone, as the task hasher
/// checks an `always` input. `!` patterns are skipped.
pub fn find_unmatched_patterns<'a>(
    patterns: &[&'a str],
    project_graph: &HashingProjectGraph,
) -> anyhow::Result<Vec<&'a str>> {
    let mut unmatched = vec![];
    for pattern in patterns.iter().filter(|p| !p.starts_with('!')) {
        if find_matching_projects(&[*pattern], project_graph)?.is_empty() {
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

fn parse_string_pattern<'a>(
    pattern: &'a str,
    projects: &IndexMap<String, Project>,
) -> ProjectPattern<'a> {
    let is_exclude = pattern.starts_with('!');
    let pattern = if is_exclude { &pattern[1..] } else { pattern };

    let index_of_first_potential_separator = pattern.find(':');

    if projects.contains_key(pattern) {
        ProjectPattern {
            exclude: is_exclude,
            pattern_type: ProjectPatternType::Name,
            value: pattern,
        }
    } else if index_of_first_potential_separator.is_none() {
        ProjectPattern {
            exclude: is_exclude,
            pattern_type: ProjectPatternType::Unlabeled,
            value: pattern,
        }
    } else {
        let index_of_first_separator =
            index_of_first_potential_separator.expect("separator was already checked");
        let (prefix, value) = pattern.split_at(index_of_first_separator);
        match ProjectPatternType::from_label(prefix) {
            Some(pattern_type) => ProjectPattern {
                exclude: is_exclude,
                pattern_type,
                value: &value[1..],
            },
            None => ProjectPattern {
                exclude: is_exclude,
                pattern_type: ProjectPatternType::Unlabeled,
                value: pattern,
            },
        }
    }
}

fn add_matching_projects_by_name<'a>(
    project_names: &[&'a str],
    projects: &'a IndexMap<String, Project>,
    pattern: &ProjectPattern,
    matched_projects: &mut IndexSet<&'a str>,
    like_js: bool,
) -> anyhow::Result<()> {
    if let Some(project_name) = projects
        .get_key_value(pattern.value)
        .map(|(k, _)| k.as_str())
    {
        if pattern.exclude {
            matched_projects.shift_remove(pattern.value);
        } else {
            matched_projects.insert(project_name);
        }
        return Ok(());
    }

    if like_js && !is_glob_pattern(pattern.value) {
        for name in project_names {
            if !contains_word(name, pattern.value) {
                continue;
            }
            if pattern.exclude {
                matched_projects.shift_remove(name);
            } else {
                matched_projects.insert(name);
            }
        }
        return Ok(());
    }

    let glob = pattern_glob(pattern.value);
    get_matching_strings(pattern.value, glob.as_deref(), project_names)
        .iter()
        .for_each(|item| {
            if pattern.exclude {
                matched_projects.shift_remove(item);
            } else {
                matched_projects.insert(item);
            }
        });

    Ok(())
}
fn add_matching_projects_by_directory<'a>(
    project_names: &[&'a str],
    projects: &IndexMap<String, Project>,
    pattern: &ProjectPattern,
    matched_projects: &mut IndexSet<&'a str>,
) -> anyhow::Result<()> {
    let glob = pattern_glob(pattern.value);
    for project_name in project_names {
        let Some(root) = projects.get(*project_name).map(|p| p.root.as_str()) else {
            continue;
        };

        if !get_matching_strings(pattern.value, glob.as_deref(), &[root]).is_empty() {
            if pattern.exclude {
                matched_projects.shift_remove(project_name);
            } else {
                matched_projects.insert(project_name);
            }
        }
    }

    Ok(())
}

fn add_matching_projects_by_tag<'a>(
    project_names: &[&'a str],
    projects: &IndexMap<String, Project>,
    pattern: &ProjectPattern,
    matched_projects: &mut IndexSet<&'a str>,
) -> anyhow::Result<()> {
    let glob = pattern_glob(pattern.value);
    for project_name in project_names {
        let project_tags = projects
            .get(*project_name)
            .and_then(|p| p.tags.as_ref())
            .map(|tags| tags.iter().map(|tag| tag.as_str()).collect::<Vec<_>>());
        let Some(tags) = project_tags else {
            continue;
        };

        if tags.contains(&pattern.value) {
            if pattern.exclude {
                matched_projects.shift_remove(project_name);
            } else {
                matched_projects.insert(project_name);
            }
            continue;
        }

        if !get_matching_strings(pattern.value, glob.as_deref(), &tags).is_empty() {
            if pattern.exclude {
                matched_projects.shift_remove(project_name);
            } else {
                matched_projects.insert(project_name);
            }
        }
    }

    Ok(())
}

/// `isGlobPattern`
pub fn is_glob_pattern(pattern: &str) -> bool {
    pattern
        .chars()
        .any(|c| matches!(c, '*' | '|' | '{' | '}' | '(' | ')' | '['))
}

/// Whether `word` is in `name`, ignoring case, with no `[@a-zA-Z0-9-]` on
/// either side: `ui` is a word of `@acme/ui`, not of `ui-kit`.
fn contains_word(name: &str, word: &str) -> bool {
    let part_of_word = |c: char| c.is_ascii_alphanumeric() || c == '@' || c == '-';
    let name: Vec<char> = name.chars().collect();
    let word: Vec<char> = word.chars().collect();
    (0..=name.len().saturating_sub(word.len())).any(|start| {
        let end = start + word.len();
        end <= name.len()
            && name[start..end]
                .iter()
                .zip(&word)
                .all(|(a, b)| a == b || regex_fold(*a) == regex_fold(*b))
            && !(start > 0 && part_of_word(name[start - 1]))
            && !(end < name.len() && part_of_word(name[end]))
    })
}

/// A regex's `i` flag without `u`: upper case, unless that is several
/// characters or turns a non-ASCII character into an ASCII one
fn regex_fold(c: char) -> char {
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(u), None) if c.is_ascii() || !u.is_ascii() => u,
        _ => c,
    }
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
    use std::collections::HashMap;

    fn graph(projects: &[(&str, &str, &[&str])]) -> HashingProjectGraph {
        let nodes = projects
            .iter()
            .map(|(name, root, tags)| {
                let project = Project {
                    name: None,
                    target_groups: None,
                    root: root.to_string(),
                    named_inputs: None,
                    tags: Some(tags.iter().map(|tag| tag.to_string()).collect()),
                    targets: IndexMap::new(),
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
        let mut found: Vec<String> = find_matching_projects(patterns, graph)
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
}
