//! Decides which tasks a change affects: the tasks it touches directly, then
//! everything that reads their outputs, then what those need in order to run.

use napi::bindgen_prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
use tracing::{debug, trace};

use super::candidates::Candidates;
use super::changed_contents::{ChangedContents, ChangedFileStatus, FileRevisions};
use super::dependency_closure::dependency_closure;
use super::dependent_outputs::compute_dependent_output_edges;
use super::touched::{ChangedExternals, InputMatches, TaskInputMatches, compute_input_matches};
use crate::native::glob::build_glob_set;
use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::tasks::types::{HashPlans, TaskGraph};
use crate::native::workspace::types::ProjectFiles;

#[napi(object)]
pub struct AffectedTasksOptions {
    /// `createNodes` globs of every loaded plugin. Resolved in TypeScript because
    /// `getPlugins` is async and spawns plugin workers.
    pub project_glob_patterns: Vec<String>,
    pub workspace_root: String,
    /// Tasks touched whatever their plan says: those of projects a dependency
    /// change names outright (`projectsAffectedByDependencyUpdates`, or a
    /// workspace project the root package.json depends on), and those whose
    /// executor hashes outside its plan. Ids not in the task graph are ignored.
    pub always_touched_task_ids: Vec<String>,
    /// External node names whose version or integrity moved. A plan carries them
    /// as `External(name)`, so a package is matched the way a path is.
    pub changed_externals: Vec<String>,
    /// Ecosystems whose manifest changed without the change being pinnable to
    /// packages, `npm` for a lock file. Every node of that type counts as
    /// moved, and a node of any other type does not: a pnpm lock file cannot
    /// have moved a Maven artifact.
    pub changed_external_types: Vec<String>,
    /// Projects `--exclude` names. Their tasks do not count as requested, but
    /// still carry a change to the tasks reading them, and can be selected as
    /// the dependencies of a requested `nx:noop`.
    pub excluded_projects: Vec<String>,
    /// The targets the command asked for. The graph also holds what they depend
    /// on, which carries a change but is selected only in place of an `nx:noop`.
    pub targets: Vec<String>,
    /// Whether a requested `nx:noop` task gives way to its dependencies, which
    /// are then selected by their own inputs. Off when dependencies do not run.
    pub expand_noops: bool,
    /// Where a field-filtered JSON input's file is read at both ends of the diff.
    /// Unset, as for `--files`, such a file counts as changed whole.
    pub revisions: Option<FileRevisions>,
    /// The runner's `selectivelyHashTsConfig`: a task hashes only its own
    /// project's tsconfig `paths` entries, rather than none.
    pub selectively_hash_ts_config: bool,
    /// Whether to return why each task was reached, for `--explain`.
    pub explain: bool,
    /// Whether each changed file was added, edited or deleted, keyed by its
    /// path as in the changed files. Unset when the files were named rather
    /// than diffed (`--files`, `--stdin`): the folder-state check then guesses.
    #[napi(ts_type = "Record<string, 'added' | 'modified' | 'deleted'>")]
    pub changed_file_statuses: Option<HashMap<String, ChangedFileStatus>>,
}

#[napi(object)]
pub struct AffectedTaskSelection {
    /// Every affected task, sorted.
    pub affected: Vec<String>,
    /// The requested tasks `affected` came from, sorted. Differs from it only
    /// where an `nx:noop` gave way to its dependencies.
    pub requested: Vec<String>,
    /// Every `nx:noop` that gave way to a task in `affected`, sorted. Includes
    /// ones reached through another noop, which `requested` leaves out.
    pub replaced_noops: Vec<String>,
    /// How many tasks `affected` was chosen from.
    pub candidate_count: u32,
    /// `affected` plus everything it depends on, sorted: what a run keeps.
    pub required: Vec<String>,
    /// Why the change reached each task. Only when `explain` was asked for.
    pub explanation: Option<AffectedTaskExplanation>,
}

/// Why the change reached each task. Covers every task it reached, not just
/// the selection, so a reason naming a producer can be looked up too.
#[napi(object)]
pub struct AffectedTaskExplanation {
    /// The reached tasks the change touched directly, sorted: a matched input,
    /// or always touched. Every other reached task was carried through outputs.
    pub touched: Vec<String>,
    /// Consumer -> the reached producers whose outputs it reads.
    pub producers_of: HashMap<String, Vec<String>>,
    /// Changed project configs no longer on disk. Every task was seeded for them.
    pub deleted_project_configs: Vec<String>,
    /// What each matching plan instruction matched. Shared rather than copied
    /// per task: one lib's fileset can be in the plan of every dependent.
    pub input_matches: Vec<TaskInputMatches>,
    /// Per reached task, the indexes of the matches above that its plan holds.
    pub task_input_matches: HashMap<String, Vec<u32>>,
}

#[napi]
pub fn affected_tasks(
    project_graph: &External<Arc<HashingProjectGraph>>,
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    hash_plans: &External<HashPlans>,
    task_graph: TaskGraph,
    changed_files: Vec<String>,
    options: AffectedTasksOptions,
    // Each project's files in the file map the hash reads, for the
    // folder-state check. Unset when the caller has none: any change then
    // counts as moving a folder's state.
    #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>> | undefined | null")]
    project_files: Option<&External<Arc<ProjectFiles>>>,
) -> Result<AffectedTaskSelection> {
    Ok(compute_affected_task_selection(
        project_graph,
        hash_plans,
        &task_graph,
        &changed_files,
        project_files.map(|files| files.as_ref().as_ref()),
        &options,
    )?)
}

pub(crate) fn compute_affected_task_selection(
    graph: &HashingProjectGraph,
    hash_plans: &HashPlans,
    task_graph: &TaskGraph,
    changed_files: &[String],
    project_files: Option<&ProjectFiles>,
    options: &AffectedTasksOptions,
) -> anyhow::Result<AffectedTaskSelection> {
    let start = Instant::now();
    let (configs, deleted) = changed_project_configs(changed_files, options);

    let matches_start = Instant::now();
    let externals = ChangedExternals::new(
        &options.changed_externals,
        &options.changed_external_types,
        &graph.external_nodes,
    );
    let contents = ChangedContents::new(
        graph,
        &options.workspace_root,
        options.revisions.as_ref(),
        changed_files,
        project_files,
        options.selectively_hash_ts_config,
    )
    .with_statuses(options.changed_file_statuses.as_ref());
    let input_matches = compute_input_matches(
        graph,
        hash_plans,
        changed_files,
        &configs,
        &externals,
        &contents,
        options.explain,
    )?;
    let matches_duration = matches_start.elapsed();

    // The project a deleted config described is gone, so no surviving task has
    // a fileset that names it and nothing narrower than everything is sound.
    let Reached {
        tasks: mut reached,
        touched,
        producers_of,
    } = if deleted.is_empty() {
        reached_by_change(hash_plans, task_graph, &input_matches.by_task, options)
    } else {
        debug!("a project config was deleted, so every task is affected");
        Reached {
            tasks: task_graph.tasks.keys().cloned().collect(),
            touched: task_graph.tasks.keys().cloned().collect(),
            producers_of: compute_dependent_output_edges(hash_plans, task_graph),
        }
    };
    reached.sort_unstable();
    let explanation = options.explain.then(|| {
        explain(
            reached.as_slice(),
            touched,
            producers_of,
            deleted,
            input_matches,
        )
    });

    let excluded: HashSet<&str> = options
        .excluded_projects
        .iter()
        .map(String::as_str)
        .collect();
    let requested: HashSet<&str> = task_graph
        .tasks
        .iter()
        .filter(|(_, task)| {
            options.targets.contains(&task.target.target)
                && !excluded.contains(task.target.project.as_str())
        })
        .map(|(id, _)| id.as_str())
        .collect();
    let candidates = if options.expand_noops {
        Candidates::through_noops(graph, task_graph, requested)
    } else {
        Candidates::as_requested(requested)
    };
    let affected: Vec<String> = reached
        .into_iter()
        .filter(|id| candidates.contains(id))
        .collect();

    let closure_start = Instant::now();
    let required = dependency_closure(task_graph, affected.iter().map(String::as_str));
    let closure_duration = closure_start.elapsed();

    debug!(
        "affected tasks selected in {:?} - {} changed files over {} tasks: {} affected, {} required (inputs matched in {:?}, closure {:?})",
        start.elapsed(),
        changed_files.len(),
        task_graph.tasks.len(),
        affected.len(),
        required.len(),
        matches_duration,
        closure_duration
    );
    let replaced_noops = candidates.noops_replaced_by(&affected);
    let mut requested: Vec<String> = affected
        .iter()
        .chain(&replaced_noops)
        .filter(|id| candidates.is_requested(id))
        .cloned()
        .collect();
    requested.sort_unstable();
    Ok(AffectedTaskSelection {
        requested,
        replaced_noops,
        candidate_count: candidates.len() as u32,
        affected,
        required,
        explanation,
    })
}

/// What a change reached before `targets` and `--exclude` narrow it, and the
/// output-read edges it was carried along.
struct Reached {
    tasks: Vec<String>,
    /// The part of `tasks` the change reached directly, not through outputs.
    touched: HashSet<String>,
    producers_of: HashMap<String, Vec<String>>,
}

/// Keeps only the edges the walk crossed: a reached consumer and a reached producer.
fn explain(
    reached: &[String],
    touched: HashSet<String>,
    producers_of: HashMap<String, Vec<String>>,
    deleted_project_configs: Vec<String>,
    InputMatches { table, mut by_task }: InputMatches,
) -> AffectedTaskExplanation {
    let is_reached = |id: &String| reached.binary_search(id).is_ok();
    let producers_of = producers_of
        .into_iter()
        .filter(|(consumer, _)| is_reached(consumer))
        .filter_map(|(consumer, producers)| {
            let mut hit: Vec<String> = producers.into_iter().filter(is_reached).collect();
            hit.sort_unstable();
            hit.dedup();
            (!hit.is_empty()).then_some((consumer, hit))
        })
        .collect();
    let mut touched: Vec<String> = touched.into_iter().collect();
    touched.sort_unstable();
    by_task.retain(|id, _| is_reached(id));
    AffectedTaskExplanation {
        touched,
        producers_of,
        deleted_project_configs,
        input_matches: table,
        task_input_matches: by_task,
    }
}

/// The tasks a change touches directly, the always-touched ones, and every
/// task reading their outputs, before filtering to the requested targets.
fn reached_by_change(
    hash_plans: &HashPlans,
    task_graph: &TaskGraph,
    input_matches: &HashMap<String, Vec<u32>>,
    options: &AffectedTasksOptions,
) -> Reached {
    let touched: HashSet<String> = input_matches
        .keys()
        .cloned()
        .chain(
            options
                .always_touched_task_ids
                .iter()
                .filter(|id| task_graph.tasks.contains_key(*id))
                .cloned(),
        )
        .collect();

    let edges_start = Instant::now();
    let producers_of = compute_dependent_output_edges(hash_plans, task_graph);
    let edges_duration = edges_start.elapsed();

    let propagate_start = Instant::now();
    let reached = affected_through_output_reads(&touched, task_graph, &producers_of);
    debug!(
        "{} touched, {} consumers of outputs ({:?}), {} reached ({:?})",
        touched.len(),
        producers_of.len(),
        edges_duration,
        reached.len(),
        propagate_start.elapsed()
    );
    Reached {
        tasks: reached,
        touched,
        producers_of,
    }
}

/// Changed paths that are project configuration, split by whether the file is
/// still on disk. Raw rather than normalized, so the stat sees the path as
/// given, the way `projects_from_project_glob_changes` does.
fn changed_project_configs(
    changed_files: &[String],
    options: &AffectedTasksOptions,
) -> (Vec<String>, Vec<String>) {
    if options.project_glob_patterns.is_empty() {
        return (Vec::new(), Vec::new());
    }
    // One set per plugin, so a glob one plugin cannot parse leaves the others'
    // configs detected.
    let globs: Vec<_> = options
        .project_glob_patterns
        .iter()
        .filter_map(
            |pattern| match build_glob_set(std::slice::from_ref(pattern)) {
                Ok(glob) => Some(glob),
                Err(_) => {
                    trace!("ignoring unparseable plugin createNodes glob: {pattern}");
                    None
                }
            },
        )
        .collect();
    let workspace_root = Path::new(&options.workspace_root);
    let mut configs = Vec::new();
    let mut deleted = Vec::new();
    for file in changed_files {
        if !globs.iter().any(|glob| glob.is_match(file)) {
            continue;
        }
        if workspace_root.join(file).exists() {
            configs.push(file.clone());
        } else {
            deleted.push(file.clone());
        }
    }
    (configs, deleted)
}

/// Carries affectedness from a producer to the tasks that read its outputs, never along
/// plain `dependsOn`. Reachability rather than an ordered pass, since continuous
/// dependencies and cycles defeat any fixed order.
fn affected_through_output_reads(
    touched: &HashSet<String>,
    task_graph: &TaskGraph,
    producers_of: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    // Skip consumers outside the task graph so the walk never reaches them.
    let known = |id: &str| task_graph.tasks.contains_key(id);

    let mut consumers_of: HashMap<&str, Vec<&str>> = HashMap::new();
    for (consumer, producers) in producers_of {
        if !known(consumer) {
            continue;
        }
        for producer in producers {
            consumers_of
                .entry(producer.as_str())
                .or_default()
                .push(consumer.as_str());
        }
    }

    let mut affected: HashSet<&str> = touched.iter().map(String::as_str).collect();
    let mut stack: Vec<&str> = affected.iter().copied().collect();
    while let Some(current) = stack.pop() {
        for consumer in consumers_of.get(current).into_iter().flatten() {
            if affected.insert(consumer) {
                stack.push(consumer);
            }
        }
    }

    affected.into_iter().map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::types::HashInstruction;
    use crate::native::test_utils::{
        edges_to, graph_of_roots as graph, hash_plans, strings, task_graph,
    };

    /// Builds a one-task plan from the given instructions.
    fn plans(task: &str, instructions: Vec<HashInstruction>) -> HashPlans {
        hash_plans(&[(task, instructions)])
    }

    /// Rooted at the repository rather than this crate, so `packages/nx/...`
    /// paths stat the real files the deletion check asks about.
    fn options(always_touched: &[&str]) -> AffectedTasksOptions {
        AffectedTasksOptions {
            project_glob_patterns: strings(&["**/project.json", "**/package.json"]),
            workspace_root: format!("{}/../..", env!("CARGO_MANIFEST_DIR")),
            always_touched_task_ids: strings(always_touched),
            changed_externals: vec![],
            changed_external_types: vec![],
            excluded_projects: vec![],
            targets: strings(&["build", "serve", "e2e"]),
            expand_noops: true,
            revisions: None,
            selectively_hash_ts_config: false,
            explain: true,
            changed_file_statuses: None,
        }
    }

    /// The matches the explanation records for `task`, when it holds one entry.
    fn only_match<'e>(e: &'e AffectedTaskExplanation, task: &str) -> &'e TaskInputMatches {
        let indexes = &e.task_input_matches[task];
        assert_eq!(indexes.len(), 1, "{task} holds one matching instruction");
        &e.input_matches[indexes[0] as usize]
    }

    #[test]
    fn a_named_input_of_only_negations_selects_the_task_and_its_dependents() {
        use crate::native::config::project::InputEntry;
        use crate::native::project_graph::hashing::{HashingProjectGraph, Project, Target};
        use crate::native::tasks::hashing::hash_planner::HashPlanner;
        use crate::native::types::NxJson;
        use napi::bindgen_prelude::External;
        use std::collections::HashMap;
        use std::sync::Arc;

        let project = |root: &str| Project {
            root: root.into(),
            named_inputs: Some(HashMap::from([(
                "production".into(),
                vec![InputEntry::Named("!{projectRoot}/**/*.spec.ts".into())].into(),
            )])),
            targets: HashMap::from([(
                "build".into(),
                Target {
                    inputs: Some(
                        vec![
                            InputEntry::Named("production".into()),
                            InputEntry::Named("^production".into()),
                        ]
                        .into(),
                    ),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        let graph = Arc::new(HashingProjectGraph {
            nodes: HashMap::from([
                ("app".to_string(), project("apps/app")),
                ("lib".to_string(), project("libs/lib")),
            ]),
            dependencies: HashMap::from([
                ("app".to_string(), strings(&["lib"])),
                ("lib".to_string(), vec![]),
            ]),
            external_nodes: HashMap::new(),
        });
        let tasks = || task_graph(&[("app:build", &[]), ("lib:build", &[])], &[]);
        let planner = HashPlanner::new(
            NxJson {
                named_inputs: None,
                max_cache_size: None,
            },
            &External::new(graph.clone()),
        );
        let plans = planner
            .get_plans_internal(vec!["app:build", "lib:build"], &tasks(), None, &[])
            .unwrap();
        let affected = |changed: &[&str]| {
            compute_affected_task_selection(
                &graph,
                &plans,
                &tasks(),
                &strings(changed),
                None,
                &options(&[]),
            )
            .unwrap()
            .affected
        };
        assert_eq!(
            affected(&["apps/app/src/index.ts"]),
            strings(&["app:build"])
        );
        assert_eq!(
            affected(&["libs/lib/src/index.ts"]),
            strings(&["app:build", "lib:build"])
        );
        assert!(affected(&["apps/app/src/index.spec.ts"]).is_empty());
    }

    /// A changed config is matched against the plugin globs here, so the plan's ProjectConfiguration fires.
    #[test]
    fn a_changed_project_config_reaches_its_consumers() {
        let g = graph(&[("a", "packages/nx"), ("b", "packages/js")]);
        let p = hash_plans(&[
            (
                "b:build",
                vec![HashInstruction::ProjectConfiguration("a".into())],
            ),
            ("c:build", vec![]),
        ]);
        let tg = task_graph(&[("b:build", &[]), ("c:build", &[])], &[]);
        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["packages/nx/package.json"]),
            None,
            &options(&[]),
        )
        .unwrap();
        assert_eq!(s.affected, strings(&["b:build"]));
    }

    /// One plugin's glob failing to parse must not switch config detection off
    /// for every other plugin.
    #[test]
    fn an_unparseable_plugin_glob_does_not_disable_the_others() {
        let g = graph(&[("a", "libs/a")]);
        let p = plans("a:build", vec![]);
        let tg = task_graph(&[("a:build", &[])], &[]);
        let options = AffectedTasksOptions {
            project_glob_patterns: strings(&["[bad", "**/project.json"]),
            ..options(&[])
        };
        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/removed/project.json"]),
            None,
            &options,
        )
        .unwrap();
        assert_eq!(s.affected, strings(&["a:build"]));
    }

    /// The project a deleted config described is gone from the graph, so no
    /// surviving task has a fileset naming it, and everything is selected.
    #[test]
    fn a_deleted_project_config_selects_every_task() {
        let g = graph(&[("a", "packages/nx")]);
        let p = hash_plans(&[("a:build", vec![]), ("b:build", vec![])]);
        let tg = task_graph(&[("a:build", &[]), ("b:build", &[])], &[]);
        let deleted = "packages/nx/does-not-exist/project.json";
        let s =
            compute_affected_task_selection(&g, &p, &tg, &strings(&[deleted]), None, &options(&[]))
                .unwrap();
        assert_eq!(s.affected, strings(&["a:build", "b:build"]));
    }

    #[test]
    fn an_always_touched_task_is_selected_and_ids_outside_the_graph_ignored() {
        let g = graph(&[("a", "libs/a")]);
        let p = hash_plans(&[("a:build", vec![])]);
        let tg = task_graph(&[("a:build", &[])], &[]);
        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &[],
            None,
            &options(&["a:build", "gone:build"]),
        )
        .unwrap();
        assert_eq!(s.affected, strings(&["a:build"]));
    }

    /// A consumer reads its producer's outputs, so the producer's change reaches it through the walk.
    #[test]
    fn propagates_from_a_producer_to_the_task_reading_its_outputs() {
        let g = graph(&[("ui", "libs/ui"), ("app", "apps/app")]);
        let p = hash_plans(&[
            (
                "ui:build",
                vec![HashInstruction::ProjectFileSet(
                    "ui".into(),
                    strings(&["libs/ui/**/*"]),
                )],
            ),
            (
                "app:build",
                vec![HashInstruction::TaskOutput(
                    "**/*.js".into(),
                    strings(&["dist/libs/ui"]),
                )],
            ),
            ("docs:build", vec![]),
        ]);
        let tg = task_graph(
            &[
                ("ui:build", &["dist/libs/ui"]),
                ("app:build", &["dist/app"]),
                ("docs:build", &["dist/docs"]),
            ],
            &[("app:build", &["ui:build"]), ("docs:build", &["ui:build"])],
        );
        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/ui/src/index.ts"]),
            None,
            &options(&[]),
        )
        .unwrap();
        // docs:build depends on ui:build but never reads its outputs, so a
        // dependsOn edge alone does not carry affectedness.
        assert_eq!(s.affected, strings(&["app:build", "ui:build"]));
    }

    /// A chain of three: reachability carries the change to the end, whatever
    /// order the walk visits in.
    #[test]
    fn propagates_along_a_chain() {
        let g = graph(&[("a", "libs/a")]);
        let p = hash_plans(&[
            (
                "a:build",
                vec![HashInstruction::ProjectFileSet(
                    "a".into(),
                    strings(&["libs/a/**/*"]),
                )],
            ),
            (
                "b:build",
                vec![HashInstruction::TaskOutput(
                    "**".into(),
                    strings(&["dist/a"]),
                )],
            ),
            (
                "c:build",
                vec![HashInstruction::TaskOutput(
                    "**".into(),
                    strings(&["dist/b"]),
                )],
            ),
        ]);
        let tg = task_graph(
            &[
                ("a:build", &["dist/a"]),
                ("b:build", &["dist/b"]),
                ("c:build", &["dist/c"]),
            ],
            &[("b:build", &["a:build"]), ("c:build", &["b:build"])],
        );
        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/a/x.ts"]),
            None,
            &options(&[]),
        )
        .unwrap();
        assert_eq!(s.affected, strings(&["a:build", "b:build", "c:build"]));
    }

    /// A served task's outputs are read across a continuous dependency, which is
    /// the only edge reaching the consumer. Propagation has to cross it: the e2e
    /// suite reads what the serve task builds, so a change under the library it
    /// serves must select it.
    #[test]
    fn propagates_across_a_continuous_only_edge() {
        let g = graph(&[
            ("lib", "libs/lib"),
            ("web", "apps/web"),
            ("e2e", "apps/e2e"),
        ]);
        let p = hash_plans(&[
            (
                "lib:build",
                vec![HashInstruction::ProjectFileSet(
                    "lib".into(),
                    strings(&["libs/lib/**/*"]),
                )],
            ),
            (
                "web:serve",
                vec![HashInstruction::TaskOutput(
                    "**".into(),
                    strings(&["dist/libs/lib"]),
                )],
            ),
            (
                "e2e:e2e",
                vec![HashInstruction::ignored_files(strings(&[
                    "dist/apps/web/**",
                ]))],
            ),
        ]);
        let mut tg = task_graph(
            &[
                ("lib:build", &["dist/libs/lib"]),
                ("web:serve", &["dist/apps/web"]),
                ("e2e:e2e", &[]),
            ],
            &[("web:serve", &["lib:build"])],
        );
        tg.continuous_dependencies
            .insert("e2e:e2e".into(), edges_to(&["web:serve"]));

        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/lib/src/x.ts"]),
            None,
            &options(&[]),
        )
        .unwrap();

        assert_eq!(
            s.affected,
            strings(&["e2e:e2e", "lib:build", "web:serve"]),
            "the e2e suite reads the served outputs and must run"
        );
    }

    /// e2e serves web, and web reads ui's build through a declared read, with no
    /// `^default` splicing ui's files into e2e's plan. The planner carries ui's
    /// TaskOutput into e2e's plan through the served task, so a change under ui
    /// has to reach e2e.
    #[test]
    fn propagates_a_task_output_across_a_continuous_dependency() {
        let g = graph(&[("ui", "libs/ui"), ("web", "apps/web"), ("e2e", "apps/e2e")]);
        let p = hash_plans(&[
            (
                "ui:build",
                vec![HashInstruction::ProjectFileSet(
                    "ui".into(),
                    strings(&["libs/ui/**/*"]),
                )],
            ),
            (
                "web:serve",
                vec![HashInstruction::TaskOutput(
                    "**/*.js".into(),
                    strings(&["dist/libs/ui"]),
                )],
            ),
            (
                "e2e:e2e",
                vec![HashInstruction::TaskOutput(
                    "**/*.js".into(),
                    strings(&["dist/libs/ui"]),
                )],
            ),
        ]);
        let mut tg = task_graph(
            &[
                ("ui:build", &["dist/libs/ui"]),
                ("web:serve", &["dist/apps/web"]),
                ("e2e:e2e", &[]),
            ],
            &[("web:serve", &["ui:build"])],
        );
        tg.continuous_dependencies
            .insert("e2e:e2e".into(), edges_to(&["web:serve"]));

        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/ui/src/x.ts"]),
            None,
            &options(&[]),
        )
        .unwrap();

        assert_eq!(
            s.affected,
            strings(&["e2e:e2e", "ui:build", "web:serve"]),
            "the suite exercising the changed library must run"
        );
    }

    /// Two serve tasks that continuously depend on each other. Affectedness is
    /// all-or-nothing across a cycle, so neither the tasks in it nor the suite
    /// reading through it may be stranded by the order they are visited in.
    #[test]
    fn a_continuous_cycle_stands_nobody_up() {
        let g = graph(&[
            ("lib", "libs/lib"),
            ("a", "apps/a"),
            ("b", "apps/b"),
            ("c", "apps/c"),
        ]);
        let p = hash_plans(&[
            (
                "lib:build",
                vec![HashInstruction::ProjectFileSet(
                    "lib".into(),
                    strings(&["libs/lib/**/*"]),
                )],
            ),
            (
                "a:serve",
                vec![HashInstruction::ignored_files(strings(&[
                    "dist/libs/lib/**",
                ]))],
            ),
            (
                "b:serve",
                vec![HashInstruction::ignored_files(strings(&["dist/apps/a/**"]))],
            ),
            (
                "c:e2e",
                vec![HashInstruction::ignored_files(strings(&["dist/apps/b/**"]))],
            ),
        ]);
        let mut tg = task_graph(
            &[
                ("lib:build", &["dist/libs/lib"]),
                ("a:serve", &["dist/apps/a"]),
                ("b:serve", &["dist/apps/b"]),
                ("c:e2e", &[]),
            ],
            &[("a:serve", &["lib:build"])],
        );
        tg.continuous_dependencies
            .insert("a:serve".into(), edges_to(&["b:serve"]));
        tg.continuous_dependencies
            .insert("b:serve".into(), edges_to(&["a:serve"]));
        tg.continuous_dependencies
            .insert("c:e2e".into(), edges_to(&["b:serve"]));

        let s = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["libs/lib/src/x.ts"]),
            None,
            &options(&[]),
        )
        .unwrap();

        assert_eq!(
            s.affected,
            strings(&["a:serve", "b:serve", "c:e2e", "lib:build"]),
            "a cycle must not decide the answer by task name"
        );
    }

    /// A `dependsOn` cycle neither hangs nor drops the tasks in it, and the
    /// answer does not move between runs.
    #[test]
    fn a_dependency_cycle_neither_hangs_nor_drops_a_task() {
        let g = graph(&[("lib", "libs/lib"), ("x", "apps/x"), ("y", "apps/y")]);
        let p = hash_plans(&[
            (
                "lib:build",
                vec![HashInstruction::ProjectFileSet(
                    "lib".into(),
                    strings(&["libs/lib/**/*"]),
                )],
            ),
            (
                "x:build",
                vec![
                    HashInstruction::TaskOutput("**".into(), strings(&["dist/libs/lib"])),
                    HashInstruction::TaskOutput("**".into(), strings(&["dist/y"])),
                ],
            ),
            (
                "y:build",
                vec![HashInstruction::TaskOutput(
                    "**".into(),
                    strings(&["dist/x"]),
                )],
            ),
        ]);
        let tg = task_graph(
            &[
                ("lib:build", &["dist/libs/lib"]),
                ("x:build", &["dist/x"]),
                ("y:build", &["dist/y"]),
            ],
            &[
                ("x:build", &["lib:build", "y:build"]),
                ("y:build", &["x:build"]),
            ],
        );

        let run = || {
            compute_affected_task_selection(
                &g,
                &p,
                &tg,
                &strings(&["libs/lib/src/x.ts"]),
                None,
                &options(&[]),
            )
            .unwrap()
            .affected
        };

        assert_eq!(run(), strings(&["lib:build", "x:build", "y:build"]));
        assert_eq!(run(), run(), "stable across runs");
    }

    // --- what a run keeps ------------------------------------------------------

    fn select(
        tg: &TaskGraph,
        p: &HashPlans,
        options: &AffectedTasksOptions,
    ) -> AffectedTaskSelection {
        compute_affected_task_selection(
            &graph(&[("app", "apps/app"), ("lib", "libs/lib")]),
            p,
            tg,
            &strings(&["x.txt"]),
            None,
            options,
        )
        .unwrap()
    }

    fn reads_x() -> HashInstruction {
        HashInstruction::WorkspaceFileSet(strings(&["{workspaceRoot}/x.txt"]))
    }

    /// An affected task still needs its upstream to run or restore from cache.
    #[test]
    fn required_adds_everything_an_affected_task_depends_on() {
        let p = hash_plans(&[("app:build", vec![reads_x()])]);
        let mut tg = task_graph(
            &[
                ("app:build", &[]),
                ("app:serve", &[]),
                ("api:serve", &[]),
                ("lib:build", &[]),
                ("util:build", &[]),
                ("other:build", &[]),
            ],
            &[
                ("app:build", &["lib:build"]),
                ("lib:build", &["util:build"]),
            ],
        );
        tg.continuous_dependencies
            .insert("app:build".into(), edges_to(&["api:serve"]));

        let s = select(&tg, &p, &options(&[]));

        assert_eq!(s.affected, strings(&["app:build"]));
        assert_eq!(
            s.required,
            strings(&["api:serve", "app:build", "lib:build", "util:build"])
        );
    }

    /// An excluded task is dropped from the selection, but a kept task that
    /// depends on it still gets it.
    #[test]
    fn an_excluded_project_is_kept_only_as_a_dependency() {
        let p = hash_plans(&[
            ("app:build", vec![reads_x()]),
            ("lib:build", vec![reads_x()]),
            ("other:build", vec![reads_x()]),
        ]);
        let tg = task_graph(
            &[("app:build", &[]), ("lib:build", &[]), ("other:build", &[])],
            &[("app:build", &["lib:build"])],
        );
        let options = AffectedTasksOptions {
            excluded_projects: strings(&["lib", "other"]),
            ..options(&[])
        };

        let s = select(&tg, &p, &options);

        assert_eq!(s.affected, strings(&["app:build"]));
        assert_eq!(s.required, strings(&["app:build", "lib:build"]));
    }

    /// Exclusion narrows what is selected, not what a change reaches.
    #[test]
    fn an_excluded_producer_still_affects_its_readers() {
        let p = hash_plans(&[
            ("lib:build", vec![reads_x()]),
            (
                "app:build",
                vec![HashInstruction::ignored_files(strings(&[
                    "dist/libs/lib/**",
                ]))],
            ),
        ]);
        let tg = task_graph(
            &[("lib:build", &["dist/libs/lib"]), ("app:build", &[])],
            &[("app:build", &["lib:build"])],
        );
        let options = AffectedTasksOptions {
            excluded_projects: strings(&["lib"]),
            ..options(&[])
        };

        let s = select(&tg, &p, &options);

        assert_eq!(s.affected, strings(&["app:build"]));
        assert_eq!(s.required, strings(&["app:build", "lib:build"]));
    }

    #[test]
    fn required_survives_a_dependency_cycle() {
        let p = hash_plans(&[("app:build", vec![reads_x()])]);
        let tg = task_graph(
            &[("app:build", &[]), ("lib:build", &[])],
            &[("app:build", &["lib:build"]), ("lib:build", &["app:build"])],
        );

        let s = select(&tg, &p, &options(&[]));

        assert_eq!(s.required, strings(&["app:build", "lib:build"]));
    }

    /// A dependency the command did not ask for is planned so a change can
    /// travel through it, but is not itself a result.
    #[test]
    fn a_dependency_only_target_is_not_reported_affected() {
        let p = hash_plans(&[("app:prebuild", vec![reads_x()]), ("app:build", vec![])]);
        let tg = task_graph(
            &[("app:prebuild", &["dist/gen"]), ("app:build", &[])],
            &[("app:build", &["app:prebuild"])],
        );
        let options = AffectedTasksOptions {
            targets: strings(&["build"]),
            ..options(&[])
        };

        let s = select(&tg, &p, &options);

        assert!(s.affected.is_empty());
        assert!(s.required.is_empty());
    }

    #[test]
    fn a_change_still_travels_through_a_dependency_only_target() {
        let p = hash_plans(&[
            ("app:prebuild", vec![reads_x()]),
            (
                "app:build",
                vec![HashInstruction::ignored_files(strings(&["dist/gen/**"]))],
            ),
        ]);
        let tg = task_graph(
            &[("app:prebuild", &["dist/gen"]), ("app:build", &[])],
            &[("app:build", &["app:prebuild"])],
        );
        let options = AffectedTasksOptions {
            targets: strings(&["build"]),
            ..options(&[])
        };

        let s = select(&tg, &p, &options);

        assert_eq!(s.affected, strings(&["app:build"]));
        assert_eq!(s.required, strings(&["app:build", "app:prebuild"]));
    }

    /// The explanation keeps what selection narrows away, so a reason naming a
    /// dependency-only producer can still be looked up.
    #[test]
    fn the_explanation_keeps_the_dependency_only_tasks_a_change_crossed() {
        let p = hash_plans(&[
            ("app:prebuild", vec![reads_x()]),
            (
                "app:build",
                vec![HashInstruction::ignored_files(strings(&["dist/gen/**"]))],
            ),
            ("app:lint", vec![]),
        ]);
        let tg = task_graph(
            &[
                ("app:prebuild", &["dist/gen"]),
                ("app:build", &[]),
                ("app:lint", &[]),
            ],
            &[("app:build", &["app:prebuild"])],
        );
        let options = AffectedTasksOptions {
            targets: strings(&["build"]),
            ..options(&[])
        };

        let e = compute_affected_task_selection(
            &graph(&[("app", "apps/app"), ("lib", "libs/lib")]),
            &p,
            &tg,
            &strings(&["x.txt"]),
            None,
            &options,
        )
        .unwrap()
        .explanation
        .unwrap();

        assert_eq!(
            e.producers_of,
            HashMap::from([("app:build".to_string(), strings(&["app:prebuild"]))])
        );
        assert_eq!(only_match(&e, "app:prebuild").files[0].file, "x.txt");
        assert!(!e.task_input_matches.contains_key("app:build"));
        assert_eq!(e.touched, strings(&["app:prebuild"]));
        assert!(e.deleted_project_configs.is_empty());
    }

    #[test]
    fn the_explanation_names_a_deleted_project_config() {
        let g = graph(&[("a", "packages/nx")]);
        let p = hash_plans(&[("a:build", vec![])]);
        let tg = task_graph(&[("a:build", &[])], &[]);
        let deleted = "packages/nx/does-not-exist/project.json";
        let e =
            compute_affected_task_selection(&g, &p, &tg, &strings(&[deleted]), None, &options(&[]))
                .unwrap()
                .explanation
                .unwrap();
        assert_eq!(e.deleted_project_configs, strings(&[deleted]));
    }

    /// A config change resolves to no files, so no fileset can name it; the
    /// explanation has to name the config itself.
    #[test]
    fn the_explanation_names_a_changed_project_config() {
        let g = graph(&[("a", "packages/nx"), ("b", "packages/js")]);
        let p = plans(
            "b:build",
            vec![HashInstruction::ProjectConfiguration("a".into())],
        );
        let tg = task_graph(&[("b:build", &[])], &[]);
        let e = compute_affected_task_selection(
            &g,
            &p,
            &tg,
            &strings(&["packages/nx/package.json"]),
            None,
            &options(&[]),
        )
        .unwrap()
        .explanation
        .unwrap();
        assert_eq!(
            only_match(&e, "b:build").project_configs,
            strings(&["packages/nx/package.json"])
        );
    }

    /// Selection alone needs only which tasks matched, not why.
    #[test]
    fn the_explanation_is_built_only_when_asked_for() {
        let p = hash_plans(&[("app:build", vec![reads_x()])]);
        let tg = task_graph(&[("app:build", &[])], &[]);
        let options = AffectedTasksOptions {
            targets: strings(&["build"]),
            explain: false,
            ..options(&[])
        };
        let s = compute_affected_task_selection(
            &graph(&[("app", "apps/app")]),
            &p,
            &tg,
            &strings(&["x.txt"]),
            None,
            &options,
        )
        .unwrap();
        assert_eq!(s.affected, strings(&["app:build"]));
        assert!(s.explanation.is_none());
    }

    /// Two tasks reaching the same instruction share one entry rather than a copy each.
    #[test]
    fn tasks_sharing_an_instruction_share_its_matches() {
        let p = hash_plans(&[("a:build", vec![reads_x()]), ("b:build", vec![reads_x()])]);
        let tg = task_graph(&[("a:build", &[]), ("b:build", &[])], &[]);
        let options = AffectedTasksOptions {
            targets: strings(&["build"]),
            ..options(&[])
        };
        let e = compute_affected_task_selection(
            &graph(&[("a", "libs/a"), ("b", "libs/b")]),
            &p,
            &tg,
            &strings(&["x.txt"]),
            None,
            &options,
        )
        .unwrap()
        .explanation
        .unwrap();
        assert_eq!(e.input_matches.len(), 1);
        assert_eq!(e.task_input_matches["a:build"], vec![0]);
        assert_eq!(e.task_input_matches["b:build"], vec![0]);
    }

    // --- nx:noop tasks ----------------------------------------------------------

    /// `noops` as `project:target` ids; every other target has no executor.
    fn select_e2e(
        noops: &[&str],
        tg: &TaskGraph,
        p: &HashPlans,
        options: AffectedTasksOptions,
    ) -> AffectedTaskSelection {
        use crate::native::project_graph::types::Target;

        let mut g = graph(&[("app", "apps/app"), ("lib", "libs/lib")]);
        for id in noops {
            let (project, target) = id.split_once(':').unwrap();
            g.nodes.get_mut(project).unwrap().targets.insert(
                target.to_string(),
                Target {
                    executor: Some("nx:noop".into()),
                    ..Default::default()
                },
            );
        }
        let options = AffectedTasksOptions {
            targets: strings(&["e2e"]),
            ..options
        };
        compute_affected_task_selection(&g, p, tg, &strings(&["x.txt"]), None, &options).unwrap()
    }

    fn atomized() -> TaskGraph {
        task_graph(
            &[("app:e2e", &[]), ("app:e2e--a", &[]), ("app:e2e--b", &[])],
            &[("app:e2e", &["app:e2e--a", "app:e2e--b"])],
        )
    }

    #[test]
    fn a_requested_noop_gives_way_to_its_affected_dependencies() {
        let p = hash_plans(&[
            ("app:e2e", vec![reads_x()]),
            ("app:e2e--a", vec![reads_x()]),
        ]);

        let s = select_e2e(&["app:e2e"], &atomized(), &p, options(&[]));

        assert_eq!(s.affected, strings(&["app:e2e--a"]));
        assert_eq!(s.required, strings(&["app:e2e--a"]));
        assert_eq!(s.requested, strings(&["app:e2e"]));
        assert_eq!(s.candidate_count, 2);
    }

    #[test]
    fn a_requested_noop_needs_no_inputs_of_its_own() {
        let p = hash_plans(&[("app:e2e--b", vec![reads_x()])]);

        let s = select_e2e(&["app:e2e"], &atomized(), &p, options(&[]));

        assert_eq!(s.affected, strings(&["app:e2e--b"]));
        assert_eq!(s.requested, strings(&["app:e2e"]));
    }

    #[test]
    fn a_noop_whose_dependencies_are_unaffected_selects_nothing() {
        let p = hash_plans(&[("app:e2e", vec![reads_x()])]);

        let s = select_e2e(&["app:e2e"], &atomized(), &p, options(&[]));

        assert!(s.affected.is_empty());
        assert!(s.required.is_empty());
        assert!(s.requested.is_empty());
    }

    #[test]
    fn a_requested_task_that_does_work_keeps_all_its_dependencies() {
        let p = hash_plans(&[("app:e2e", vec![reads_x()])]);

        let s = select_e2e(&[], &atomized(), &p, options(&[]));

        assert_eq!(s.affected, strings(&["app:e2e"]));
        assert_eq!(
            s.required,
            strings(&["app:e2e", "app:e2e--a", "app:e2e--b"])
        );
    }

    #[test]
    fn noops_are_followed_through_noops_and_cycles() {
        let p = hash_plans(&[("lib:e2e--a", vec![reads_x()])]);
        let tg = task_graph(
            &[("app:e2e", &[]), ("lib:group", &[]), ("lib:e2e--a", &[])],
            &[
                ("app:e2e", &["lib:group"]),
                ("lib:group", &["lib:e2e--a", "app:e2e"]),
            ],
        );

        let s = select_e2e(&["app:e2e", "lib:group"], &tg, &p, options(&[]));

        assert_eq!(s.affected, strings(&["lib:e2e--a"]));
        assert_eq!(s.requested, strings(&["app:e2e"]));
        assert_eq!(s.replaced_noops, strings(&["app:e2e", "lib:group"]));
    }

    #[test]
    fn a_noop_gives_way_to_its_continuous_dependencies() {
        let p = hash_plans(&[("app:serve", vec![reads_x()])]);
        let mut tg = task_graph(&[("app:e2e", &[]), ("app:serve", &[])], &[]);
        tg.continuous_dependencies
            .insert("app:e2e".into(), edges_to(&["app:serve"]));

        let s = select_e2e(&["app:e2e"], &tg, &p, options(&[]));

        assert_eq!(s.affected, strings(&["app:serve"]));
    }

    #[test]
    fn a_noop_without_dependencies_is_selected_by_its_own_inputs() {
        let p = hash_plans(&[("app:e2e", vec![reads_x()])]);
        let tg = task_graph(&[("app:e2e", &[])], &[]);

        let s = select_e2e(&["app:e2e"], &tg, &p, options(&[]));

        assert_eq!(s.affected, strings(&["app:e2e"]));
    }

    #[test]
    fn a_noop_stays_when_noops_are_not_expanded() {
        let p = hash_plans(&[
            ("app:e2e", vec![reads_x()]),
            ("app:e2e--a", vec![reads_x()]),
        ]);
        let options = AffectedTasksOptions {
            expand_noops: false,
            ..options(&[])
        };

        let s = select_e2e(&["app:e2e"], &atomized(), &p, options);

        assert_eq!(s.affected, strings(&["app:e2e"]));
    }

    /// A kept task that depends on a noop still orders after everything behind it.
    #[test]
    fn a_noop_that_a_selected_task_depends_on_still_runs() {
        let p = hash_plans(&[("lib:e2e", vec![reads_x()])]);
        let tg = task_graph(
            &[("lib:e2e", &[]), ("app:e2e", &[]), ("app:e2e--a", &[])],
            &[("lib:e2e", &["app:e2e"]), ("app:e2e", &["app:e2e--a"])],
        );

        let s = select_e2e(&["app:e2e"], &tg, &p, options(&[]));

        assert_eq!(s.affected, strings(&["lib:e2e"]));
        assert_eq!(s.required, strings(&["app:e2e", "app:e2e--a", "lib:e2e"]));
    }

    #[test]
    fn an_excluded_noop_is_not_expanded() {
        let p = hash_plans(&[("app:e2e--a", vec![reads_x()])]);
        let options = AffectedTasksOptions {
            excluded_projects: strings(&["app"]),
            ..options(&[])
        };

        let s = select_e2e(&["app:e2e"], &atomized(), &p, options);

        assert!(s.affected.is_empty());
    }
}
