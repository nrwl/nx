use napi::bindgen_prelude::*;
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use tracing::trace;

use super::locators::all_project_names;
use crate::native::config::project::{InputDefinition, InputEntries, InputEntry};
use crate::native::glob::normalize_glob;
use crate::native::project_graph::hashing::{HashingProjectGraph, Project, Target};
use crate::native::tasks::hashing::hashers::FileSet;
use crate::native::types::NxJson;

/// What a matched implicit pattern marks affected.
enum Implicit<'a> {
    AllProjects,
    Projects(Vec<&'a str>),
}

/// Matches changed files against `nx.json` and against every `{workspaceRoot}/…`
/// fileset declared by a target input.
pub(super) fn implicitly_touched_projects(
    graph: &HashingProjectGraph,
    nx_json: &NxJson,
    touched_files: &[String],
) -> Result<Vec<String>> {
    // BTreeMap so the scan, and its logs, run in a stable order.
    let mut implicits: std::collections::BTreeMap<&str, Implicit> = Default::default();
    implicits.insert("nx.json", Implicit::AllProjects);

    let base_named_inputs = nx_json_named_inputs(nx_json);
    let mut visiting: HashSet<&str> = HashSet::new();
    let mut filesets: Vec<&str> = Vec::new();

    for (name, project) in &graph.nodes {
        let named_inputs = merged_named_inputs(&base_named_inputs, project);
        filesets.clear();
        visiting.clear();
        workspace_root_filesets(
            &project.targets,
            &named_inputs,
            &mut visiting,
            &mut filesets,
        );
        for pattern in filesets.drain(..) {
            let entry = implicits
                .entry(pattern)
                .or_insert_with(|| Implicit::Projects(Vec::new()));
            // `nx.json` stays AllProjects even if a target declares it as an input.
            if let Implicit::Projects(projects) = entry {
                projects.push(name.as_str());
            }
        }
    }

    let mut touched: BTreeSet<&str> = BTreeSet::new();
    for (pattern, implicit) in &implicits {
        // Read the way the hasher reads it: slashes collapsed, and a literal path
        // is that file or everything under it.
        let pattern = normalize_glob(pattern);
        let changed = match FileSet::parse(std::slice::from_ref(&pattern)) {
            Ok(fileset) => touched_files.iter().any(|file| fileset.matches(file)),
            // Taken literally, as minimatch did, so the change still selects the
            // project and the run surfaces the hasher's error for this glob.
            Err(_) => {
                trace!("matching unparseable input fileset literally: {{workspaceRoot}}/{pattern}");
                touched_files
                    .iter()
                    .any(|file| file == &pattern || is_under(file, &pattern))
            }
        };
        if !changed {
            continue;
        }
        match implicit {
            Implicit::AllProjects => return Ok(all_project_names(graph)),
            Implicit::Projects(projects) => touched.extend(projects.iter().copied()),
        }
    }

    Ok(touched.into_iter().map(String::from).collect())
}

fn is_under(file: &str, folder: &str) -> bool {
    file.strip_prefix(folder)
        .is_some_and(|rest| rest.starts_with('/'))
}

type NamedInputs<'a> = HashMap<&'a str, &'a InputEntries>;

fn nx_json_named_inputs(nx_json: &NxJson) -> NamedInputs<'_> {
    nx_json
        .named_inputs
        .iter()
        .flat_map(|named| named.iter().map(|(k, v)| (k.as_str(), v)))
        .collect()
}

/// Borrows the workspace-level map unless the project declares its own `namedInputs`.
fn merged_named_inputs<'a>(
    base: &'a NamedInputs<'a>,
    project: &'a Project,
) -> Cow<'a, NamedInputs<'a>> {
    match &project.named_inputs {
        Some(own) if !own.is_empty() => {
            let mut merged = base.clone();
            merged.extend(own.iter().map(|(k, v)| (k.as_str(), v)));
            Cow::Owned(merged)
        }
        _ => Cow::Borrowed(base),
    }
}

/// Collects `{workspaceRoot}/…` filesets from every target's inputs, prefix stripped.
/// `out` and `visiting` are caller-owned so the per-project loop reuses them.
fn workspace_root_filesets<'a>(
    targets: &'a HashMap<String, Target>,
    named_inputs: &NamedInputs<'a>,
    visiting: &mut HashSet<&'a str>,
    out: &mut Vec<&'a str>,
) {
    for target in targets.values() {
        if let Some(inputs) = &target.inputs {
            collect_filesets(inputs, named_inputs, visiting, out);
        }
    }
}

const WORKSPACE_ROOT: &str = "{workspaceRoot}/";

fn collect_filesets<'a>(
    inputs: &'a [InputEntry],
    named_inputs: &NamedInputs<'a>,
    // Guards a named input that references itself.
    visiting: &mut HashSet<&'a str>,
    out: &mut Vec<&'a str>,
) {
    for input in inputs {
        match input {
            InputEntry::Named(value) => {
                if let Some(referenced) = named_inputs.get(value.as_str()) {
                    if visiting.insert(value.as_str()) {
                        collect_filesets(referenced, named_inputs, visiting, out);
                        visiting.remove(value.as_str());
                    }
                } else if let Some(rest) = value.strip_prefix(WORKSPACE_ROOT) {
                    out.push(rest);
                }
            }
            InputEntry::Definition(InputDefinition::Fileset { fileset, .. }) => {
                if let Some(rest) = fileset.strip_prefix(WORKSPACE_ROOT) {
                    out.push(rest);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::test_utils::{files, graph, project};

    fn string_inputs(values: &[&str]) -> InputEntries {
        values
            .iter()
            .map(|v| InputEntry::Named(v.to_string()))
            .collect()
    }

    fn fileset_inputs(values: &[(&str, bool)]) -> InputEntries {
        values
            .iter()
            .map(|(fileset, include_ignored)| {
                InputEntry::Definition(InputDefinition::Fileset {
                    fileset: (*fileset).to_string(),
                    dependencies: None,
                    include_ignored: Some(*include_ignored),
                    always: None,
                    rest: Default::default(),
                })
            })
            .collect()
    }

    fn target_with_inputs(inputs: &[&str]) -> Target {
        Target {
            inputs: Some(string_inputs(inputs)),
            ..Default::default()
        }
    }

    fn nx_json_with_files_named_input() -> NxJson {
        NxJson {
            named_inputs: Some(HashMap::from([(
                "files".to_string(),
                string_inputs(&["{workspaceRoot}/a.txt"]),
            )])),
            max_cache_size: None,
        }
    }

    #[test]
    fn returns_projects_whose_named_input_covers_a_changed_file() {
        let mut a = project("a");
        a.named_inputs = Some(HashMap::from([(
            "projectSpecificFiles".to_string(),
            string_inputs(&["{workspaceRoot}/a.txt"]),
        )]));
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["projectSpecificFiles"]),
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert_eq!(
            implicitly_touched_projects(&g, &nx_json_with_files_named_input(), &files(&["a.txt"]))
                .unwrap(),
            vec!["a"]
        );
    }

    #[test]
    fn returns_projects_whose_target_input_covers_a_changed_file() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["{workspaceRoot}/a.txt"]),
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert_eq!(
            implicitly_touched_projects(&g, &nx_json_with_files_named_input(), &files(&["a.txt"]))
                .unwrap(),
            vec!["a"]
        );
    }

    #[test]
    fn includes_disk_backed_filesets_in_implicit_projects() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            Target {
                inputs: Some(fileset_inputs(&[("{workspaceRoot}/generated", true)])),
                ..Default::default()
            },
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert_eq!(
            implicitly_touched_projects(
                &g,
                &nx_json_with_files_named_input(),
                &files(&["generated"])
            )
            .unwrap(),
            vec!["a"]
        );
    }

    #[test]
    fn resolves_named_inputs_declared_in_nx_json() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["files", "{workspaceRoot}/b.txt"]),
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);
        let nx_json = nx_json_with_files_named_input();

        assert_eq!(
            implicitly_touched_projects(&g, &nx_json, &files(&["a.txt"])).unwrap(),
            vec!["a"]
        );
        assert_eq!(
            implicitly_touched_projects(&g, &nx_json, &files(&["b.txt"])).unwrap(),
            vec!["a"]
        );
    }

    #[test]
    fn ignores_named_inputs_no_target_references() {
        let mut a = project("a");
        a.named_inputs = Some(HashMap::from([(
            "files".to_string(),
            string_inputs(&["{workspaceRoot}/a.txt"]),
        )]));
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert!(
            implicitly_touched_projects(&g, &nx_json_with_files_named_input(), &files(&["a.txt"]))
                .unwrap()
                .is_empty()
        );
    }

    /// Asserted sorted: `nx show projects --affected --json` surfaces this list
    /// directly, and `HashingProjectGraph.nodes` is a `HashMap`, so without the sort the
    /// same set would come back in a different order every run.
    #[test]
    fn returns_every_project_when_nx_json_is_touched() {
        let g = graph(vec![
            ("zebra", project("zebra")),
            ("alpha", project("alpha")),
            ("mike", project("mike")),
        ]);
        assert_eq!(
            implicitly_touched_projects(
                &g,
                &nx_json_with_files_named_input(),
                &files(&["nx.json"])
            )
            .unwrap(),
            vec!["alpha", "mike", "zebra"]
        );
    }

    #[test]
    fn a_literal_fileset_covers_everything_under_it() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["{workspaceRoot}/generated"]),
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert_eq!(
            implicitly_touched_projects(
                &g,
                &nx_json_with_files_named_input(),
                &files(&["generated/api.ts"])
            )
            .unwrap(),
            vec!["a"]
        );
    }

    #[test]
    fn repeated_slashes_in_a_fileset_still_match() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["{workspaceRoot}/config//**/*.json"]),
        )]);
        let g = graph(vec![("a", a), ("b", project("b"))]);

        assert_eq!(
            implicitly_touched_projects(
                &g,
                &nx_json_with_files_named_input(),
                &files(&["config/dev.json"])
            )
            .unwrap(),
            vec!["a"]
        );
    }

    /// A malformed fileset is matched literally rather than aborting the command
    /// or being dropped.
    #[test]
    fn an_unparseable_fileset_matches_its_literal_path() {
        let mut a = project("a");
        a.targets = HashMap::from([(
            "build".to_string(),
            target_with_inputs(&["{workspaceRoot}/config/[dev.json"]),
        )]);
        let g = graph(vec![("a", a)]);
        let touched = |file| {
            implicitly_touched_projects(&g, &nx_json_with_files_named_input(), &files(&[file]))
                .unwrap()
        };

        assert_eq!(touched("config/[dev.json"), vec!["a"]);
        assert!(touched("config/dev.json").is_empty());
    }

    /// A named input that references itself terminates instead of overflowing the stack.
    #[test]
    fn terminates_on_a_self_referencing_named_input() {
        let mut a = project("a");
        a.named_inputs = Some(HashMap::from([(
            "loop".to_string(),
            string_inputs(&["loop", "{workspaceRoot}/a.txt"]),
        )]));
        a.targets = HashMap::from([("build".to_string(), target_with_inputs(&["loop"]))]);
        let g = graph(vec![("a", a)]);

        assert_eq!(
            implicitly_touched_projects(&g, &nx_json_with_files_named_input(), &files(&["a.txt"]))
                .unwrap(),
            vec!["a"]
        );
    }
}
