use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::tasks::hashing::dep_outputs::collect_continuous_dependencies;
use crate::native::tasks::hashing::hashers::OnceCache;
use crate::native::tasks::hashing::inputs::get_inputs;
use crate::native::tasks::hashing::plan_memo::PlanMemo;
use crate::native::tasks::hashing::ultracache_eligibility::{
    self, EligibilityInputs, UltracacheEligibilityOptions,
};
use crate::native::tasks::types::{
    ALWAYS_ON_WORKSPACE_FILES, HashInstruction, HashPlans, InstructionPool, Task, TaskGraph,
};
use crate::native::types::NxJson;
use crate::native::ultracache::UltracacheConfigurations;
use napi::bindgen_prelude::{ClassInstance, External};
use rayon::prelude::*;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, OnceLock};
use tracing::trace;

use super::plan::{Plan, PlanBuilder, kind};
use super::recorded_globs::RecordedGlobs;

mod cycle_groups;
mod deferral;
mod dependencies;
mod inputs;
mod ultracache;

use cycle_groups::CycleGroupsSlot;
use deferral::deferred_tasks;
pub(super) use deferral::overlaps_any;
pub(crate) use deferral::walk_root;
use dependencies::{LocalDependencyInputs, SubtreeResult, VisitedTracker};
use inputs::find_external_dependency_node_names;
use ultracache::{AlwaysIds, UltracacheContext, drop_ultracache_duplicates};

pub(super) const ROOT_TSCONFIG_FILES: [&str; 2] = ["tsconfig.base.json", "tsconfig.json"];
/// Hashed by the always-on workspace fileset every plan carries.
pub(super) const ALWAYS_ON_FILES: [&str; 3] = ["nx.json", ".gitignore", ".nxignore"];

/// Shares its state, memos included, with clones such as the native orchestrator's
#[napi]
#[derive(Clone)]
pub struct HashPlanner {
    state: Arc<HashPlannerState>,
}

impl std::ops::Deref for HashPlanner {
    type Target = HashPlannerState;

    fn deref(&self) -> &HashPlannerState {
        &self.state
    }
}

pub struct HashPlannerState {
    nx_json: NxJson,
    project_graph: Arc<HashingProjectGraph>,
    /// Each external node mapped to its transitive project-node deps, memoized per instance.
    external_deps_mapped: OnceLock<HashMap<String, Vec<String>>>,
    external_node_names: OnceLock<OnceCache<Vec<String>>>,
    /// Memoized instruction ids contributed by (dependency project, propagated
    /// input), including its whole transitive closure. Shared across all tasks
    /// in all get_plans calls: values derive only from the immutable project
    /// graph and nx_json. Only consulted for acyclic dependency closures — see
    /// `dependency_memo_enabled`.
    subtree_memo: dashmap::DashMap<String, SubtreeResult>,
    /// Own-project instructions can be reused even when a cyclic closure must
    /// still be traversed. Filled by that per-task fallback and by `cycle_groups`.
    local_inputs_memo: OnceLock<OnceCache<LocalDependencyInputs>>,
    acyclic_dependency_projects: OnceLock<hashbrown::HashSet<String>>,
    /// Per propagated input, the dependency graph's cycles condensed into
    /// shared plans (see `cycle_rooted_inputs`).
    cycle_groups: dashmap::DashMap<String, Arc<CycleGroupsSlot>>,
    /// The project rooted at ".", owner of reads no other project root holds.
    workspace_root_project: OnceLock<Option<String>>,
    /// Project name by root, for attributing observed reads to their owner.
    project_by_root: OnceLock<HashMap<String, String>>,
    /// `project_by_root`'s keys, sorted.
    project_roots: OnceLock<BTreeSet<String>>,
    /// Interner backing every plan this planner produces.
    instruction_pool: Arc<InstructionPool>,
    /// Whole-task plans from earlier calls, reused while the task graph
    /// around them and the Ultracache configurations are unchanged.
    plan_memo: PlanMemo,
}

#[napi]
impl HashPlanner {
    #[napi(constructor)]
    pub fn new(
        nx_json: NxJson,
        #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
            Arc<HashingProjectGraph>,
        >,
    ) -> Self {
        Self {
            state: Arc::new(HashPlannerState {
                nx_json,
                project_graph: Arc::clone(project_graph),
                external_deps_mapped: OnceLock::new(),
                external_node_names: OnceLock::new(),
                subtree_memo: Default::default(),
                local_inputs_memo: OnceLock::new(),
                acyclic_dependency_projects: OnceLock::new(),
                cycle_groups: Default::default(),
                workspace_root_project: OnceLock::new(),
                project_by_root: OnceLock::new(),
                project_roots: OnceLock::new(),
                instruction_pool: Arc::new(InstructionPool::new()),
                plan_memo: PlanMemo::default(),
            }),
        }
    }

    fn project_by_root(&self) -> &HashMap<String, String> {
        self.project_by_root.get_or_init(|| {
            self.project_graph
                .nodes
                .iter()
                .filter(|(_, project)| project.root != ".")
                .map(|(name, project)| {
                    (project.root.trim_end_matches('/').to_string(), name.clone())
                })
                .collect()
        })
    }

    /// Every project root except the workspace root's own, sorted.
    fn project_roots(&self) -> &BTreeSet<String> {
        self.project_roots
            .get_or_init(|| self.project_by_root().keys().cloned().collect())
    }

    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn project_graph(&self) -> &HashingProjectGraph {
        &self.project_graph
    }

    /// Whether the task's own inputs read a dependency's outputs. One whose
    /// inputs do not expand is left to planning, which reports why.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn has_deps_outputs(&self, task: &Task) -> bool {
        get_inputs(task, &self.project_graph, &self.nx_json)
            .is_ok_and(|inputs| !inputs.deps_outputs.is_empty())
    }

    pub fn get_plans_internal(
        &self,
        task_ids: Vec<&str>,
        task_graph: &TaskGraph,
        configurations: Option<&UltracacheConfigurations>,
        custom_hasher_task_ids: &[String],
    ) -> anyhow::Result<HashPlans> {
        let (plans, failed) =
            self.plan(task_ids, task_graph, configurations, custom_hasher_task_ids);
        match failed.into_iter().min_by(|(a, _), (b, _)| a.cmp(b)) {
            Some((_, e)) => Err(e),
            None => Ok(plans),
        }
    }

    /// `get_plans_internal`, with each task that fails to plan in
    /// `HashPlans::failed` instead of failing the rest
    pub fn get_plans_settled(
        &self,
        task_ids: Vec<&str>,
        task_graph: &TaskGraph,
        configurations: Option<&UltracacheConfigurations>,
        custom_hasher_task_ids: &[String],
    ) -> HashPlans {
        let (mut plans, failed) =
            self.plan(task_ids, task_graph, configurations, custom_hasher_task_ids);
        plans.failed = failed
            .into_iter()
            .map(|(id, e)| (id, format!("{e:#}")))
            .collect();
        plans
    }

    fn plan(
        &self,
        task_ids: Vec<&str>,
        task_graph: &TaskGraph,
        configurations: Option<&UltracacheConfigurations>,
        custom_hasher_task_ids: &[String],
    ) -> (HashPlans, HashMap<String, anyhow::Error>) {
        let function_start = std::time::Instant::now();
        let memo = self.plan_memo.begin(
            task_graph,
            configurations.map(|configurations| {
                let resolution = configurations.resolution_ref();
                (resolution.requested_commit.clone(), resolution.fetched_at)
            }),
            custom_hasher_task_ids,
        );
        let to_plan = memo.missing(&task_ids);
        let ultracache_tasks = configurations.map(|configurations| {
            ultracache_eligibility::resolve(
                configurations,
                to_plan
                    .iter()
                    .filter_map(|id| task_graph.tasks.get_key_value(*id))
                    .map(|(id, task)| (id.as_str(), task.ultracache.as_ref())),
                &EligibilityInputs {
                    custom_hasher: custom_hasher_task_ids.iter().cloned().collect(),
                    continuous: to_plan
                        .iter()
                        .filter(|id| {
                            task_graph
                                .tasks
                                .get(**id)
                                .is_some_and(|task| task.continuous == Some(true))
                        })
                        .map(|id| id.to_string())
                        .collect(),
                },
            )
            .tasks
        });

        let globs = ultracache_tasks
            .as_ref()
            .and_then(|tasks| tasks.values().next())
            .map(|t| {
                RecordedGlobs::new(&t.dictionary, self.project_by_root(), self.project_roots())
            });

        trace!("Starting get_plans_internal for {} tasks", task_ids.len());

        let external_deps_mapped = self
            .external_deps_mapped
            .get_or_init(|| self.compute_external_deps());
        let setup_duration = function_start.elapsed();

        trace!("External deps setup completed in {:?}", setup_duration);

        let pool = &self.instruction_pool;
        // Every hash carries the installed nx version: hashing changes between
        // releases. `.nx/installation` pins it in nx.json, which every plan hashes.
        let nx_version_ids: Vec<u32> = find_external_dependency_node_names(
            "nx",
            &self.project_graph,
            &self.external_node_names,
        )
        .into_iter()
        .map(|node| pool.intern(HashInstruction::External(node.clone())))
        .collect();
        let parallel_start = std::time::Instant::now();
        let results: Vec<(&str, anyhow::Result<Plan>)> = to_plan
            .par_iter()
            .map(|id| {
                (
                    *id,
                    (|| -> anyhow::Result<Plan> {
                        let task = task_graph
                            .tasks
                            .get(*id)
                            .ok_or_else(|| anyhow::anyhow!("Task with id '{id}' not found"))?;
                        let inputs = get_inputs(task, &self.project_graph, &self.nx_json)?;

                        let target = self.target_input(
                            &task.target.project,
                            &task.target.target,
                            &inputs.self_inputs,
                            external_deps_mapped,
                        )?;
                        let mut hashes_all = hashes_all_externals(target.as_deref());

                        let always_on_id = pool.intern(HashInstruction::WorkspaceFileSet(
                            ALWAYS_ON_WORKSPACE_FILES
                                .iter()
                                .map(|f| f.to_string())
                                .collect(),
                        ));
                        let mut builder = PlanBuilder::default();
                        builder.ids(
                            target
                                .unwrap_or(vec![])
                                .into_iter()
                                .chain(vec![HashInstruction::Environment(
                                    "NX_CLOUD_ENCRYPTION_KEY".into(),
                                )])
                                .map(|instruction| pool.intern(instruction))
                                .chain([always_on_id]),
                        );

                        let context = ultracache_tasks
                            .as_ref()
                            .and_then(|tasks| tasks.get(*id))
                            .map(UltracacheContext::new);
                        let mut always = AlwaysIds::collecting(context.is_some());
                        builder.include(self.self_and_deps_inputs(
                            &task.target.project,
                            task,
                            &inputs,
                            task_graph,
                            external_deps_mapped,
                            &mut VisitedTracker::new(task.target.project.as_str()),
                            context.as_ref(),
                            &mut always,
                        )?);

                        if let Some(context) = &context {
                            builder = self.replace_with_configuration(
                                task,
                                task_graph,
                                context,
                                globs.as_ref().unwrap(),
                                builder.finish(pool),
                                always_on_id,
                                always,
                            );
                        }

                        // A continuous dependency serves this task from its own process, so
                        // its declared inputs and externals are hashed here, and its own
                        // servers' in turn, unless the edge has `inputs: false`.
                        // Continuous tasks never hash from a configuration:
                        // what they read depends on which clients they served. When it reads
                        // its builds' outputs, those land in this plan too, which holds the
                        // task back from the up-front batch.
                        for dep_task in collect_continuous_dependencies(task_graph, id) {
                            let dep_inputs =
                                get_inputs(dep_task, &self.project_graph, &self.nx_json)?;
                            let dep_target = self.target_input(
                                &dep_task.target.project,
                                &dep_task.target.target,
                                &dep_inputs.self_inputs,
                                external_deps_mapped,
                            )?;
                            hashes_all |= hashes_all_externals(dep_target.as_deref());
                            builder.ids(
                                dep_target
                                    .unwrap_or_default()
                                    .into_iter()
                                    .map(|instruction| pool.intern(instruction)),
                            );
                            builder.include(self.self_and_deps_inputs(
                                &dep_task.target.project,
                                dep_task,
                                &dep_inputs,
                                task_graph,
                                external_deps_mapped,
                                &mut VisitedTracker::new(dep_task.target.project.as_str()),
                                None,
                                &mut AlwaysIds::collecting(false),
                            )?);
                        }

                        builder.ids(nx_version_ids.iter().copied());
                        let mut plan = builder.finish(pool);
                        if context.is_some() {
                            plan = drop_ultracache_duplicates(pool, plan);
                        }
                        // `AllExternalDependencies` already hashes every external node.
                        if hashes_all {
                            plan = plan.only(!kind::EXTERNAL);
                        }
                        Ok(plan)
                    })(),
                )
            })
            .collect();
        let mut planned = HashMap::new();
        let mut failed = HashMap::new();
        for (id, result) in results {
            match result {
                Ok(plan) => {
                    planned.insert(id.to_string(), plan);
                }
                Err(e) => {
                    failed.insert(id.to_string(), e);
                }
            }
        }

        let parallel_duration = parallel_start.elapsed();
        let total_duration = function_start.elapsed();

        if failed.is_empty() {
            tracing::debug!(
                "get_plans_internal COMPLETED in {:?} - processed {} tasks, {} reused (setup: {:?}, parallel_planning: {:?}, pool: {} unique instructions)",
                total_duration,
                task_ids.len(),
                task_ids.len() - to_plan.len(),
                setup_duration,
                parallel_duration,
                self.instruction_pool.len()
            );
        } else {
            tracing::debug!(
                "get_plans_internal FAILED in {:?} for {} of {} tasks",
                total_duration,
                failed.len(),
                task_ids.len()
            );
        }

        crate::native::profiler::record_ms(
            "hash_planner::setup_external_deps",
            setup_duration.as_secs_f64() * 1000.0,
        );
        crate::native::profiler::record_ms(
            "hash_planner::parallel_planning",
            parallel_duration.as_secs_f64() * 1000.0,
        );
        crate::native::profiler::record_ms(
            "hash_planner::total",
            total_duration.as_secs_f64() * 1000.0,
        );

        let plans = memo.finish(planned, &task_ids);
        let deferral_start = std::time::Instant::now();
        let deferred = deferred_tasks(&plans, pool, task_graph);
        crate::native::profiler::record_ms(
            "hash_planner::deferral",
            deferral_start.elapsed().as_secs_f64() * 1000.0,
        );
        let plans = HashPlans {
            pool: Arc::clone(&self.instruction_pool),
            plans,
            deferred,
            failed: HashMap::new(),
        };
        (plans, failed)
    }

    /// Materialized, Ord-sorted plans for the string-returning JS API; the
    /// hashing path uses `get_plans_reference` and never materializes.
    pub fn get_plans_materialized(
        &self,
        task_ids: Vec<&str>,
        task_graph: TaskGraph,
        configurations: Option<&UltracacheConfigurations>,
        custom_hasher_task_ids: &[String],
    ) -> anyhow::Result<HashMap<String, Vec<HashInstruction>>> {
        let hash_plans = self.get_plans_internal(
            task_ids,
            &task_graph,
            configurations,
            custom_hasher_task_ids,
        )?;
        Ok(hash_plans
            .plans
            .into_iter()
            .map(|(task_id, ids)| {
                let mut instructions: Vec<HashInstruction> = ids
                    .ids()
                    .iter()
                    .map(|&id| hash_plans.pool.get(id).value().clone())
                    .collect();
                instructions.par_sort();
                (task_id, instructions)
            })
            .collect())
    }

    /// `configurations` is this run's Ultracache configurations; a task with an
    /// eligible entry hashes its observed reads instead of its declared
    /// filesets, except `always` ones.
    /// `options` carries the task ids decided in JS, where executors and
    /// target configuration are resolved.
    #[napi(ts_return_type = "Record<string, string[]>")]
    pub fn get_plans(
        &self,
        task_ids: Vec<String>,
        task_graph: TaskGraph,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> anyhow::Result<HashMap<String, Vec<HashInstruction>>> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        let options = options.unwrap_or_default();
        self.get_plans_materialized(
            task_ids,
            task_graph,
            configurations.as_deref(),
            options.custom_hasher_task_ids.as_deref().unwrap_or(&[]),
        )
    }

    /// `task_graph` is a `taskGraphReference`, so a graph planned against many
    /// times crosses N-API once
    #[napi(ts_return_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    pub fn get_plans_reference(
        &self,
        task_ids: Vec<String>,
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<TaskGraph>,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> anyhow::Result<External<HashPlans>> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        let options = options.unwrap_or_default();
        let plans = self.get_plans_internal(
            task_ids,
            task_graph,
            configurations.as_deref(),
            options.custom_hasher_task_ids.as_deref().unwrap_or(&[]),
        )?;
        Ok(External::new(plans))
    }

    /// `getPlansReference`, with each task that fails to plan kept for
    /// `hashPlansSettled` to report instead of failing the rest
    #[napi(ts_return_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
    pub fn get_plans_reference_settled(
        &self,
        task_ids: Vec<String>,
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<TaskGraph>,
        configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
        options: Option<UltracacheEligibilityOptions>,
    ) -> External<HashPlans> {
        let task_ids: Vec<&str> = task_ids.iter().map(|s| s.as_str()).collect();
        let options = options.unwrap_or_default();
        External::new(self.get_plans_settled(
            task_ids,
            task_graph,
            configurations.as_deref(),
            options.custom_hasher_task_ids.as_deref().unwrap_or(&[]),
        ))
    }
}

/// A graph converted once, for `getPlansReference`. Its structure must not
/// change afterwards, as `pruneTaskGraph` already assumes.
#[napi(ts_return_type = "ExternalObject<TaskGraph>")]
pub fn task_graph_reference(task_graph: TaskGraph) -> External<TaskGraph> {
    External::new(task_graph)
}

fn hashes_all_externals(instructions: Option<&[HashInstruction]>) -> bool {
    instructions.is_some_and(|instructions| {
        instructions
            .iter()
            .any(|i| matches!(i, HashInstruction::AllExternalDependencies))
    })
}

#[cfg(test)]
mod plan_memo_tests {
    use super::*;
    use crate::native::config::project::{InputDefinition, InputEntry};
    use crate::native::project_graph::hashing::{Project, Target};
    use crate::native::test_utils::task_graph;

    /// `app:build` reads `lib:build`'s outputs, so its plan embeds them.
    fn planner() -> HashPlanner {
        let project = |root: &str, inputs| Project {
            root: root.into(),
            targets: HashMap::from([(
                "build".into(),
                Target {
                    inputs: Some(inputs),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        let graph = HashingProjectGraph {
            nodes: HashMap::from([
                (
                    "lib".into(),
                    project(
                        "libs/lib",
                        vec![InputEntry::Named("{projectRoot}/**/*".into())].into(),
                    ),
                ),
                (
                    "app".into(),
                    project(
                        "apps/app",
                        vec![
                            InputEntry::Named("{projectRoot}/**/*".into()),
                            InputEntry::Definition(InputDefinition::DependentTasksOutputFiles {
                                dependent_tasks_output_files: "**/*.js".into(),
                                transitive: None,
                            }),
                        ]
                        .into(),
                    ),
                ),
            ]),
            dependencies: HashMap::from([
                ("app".into(), vec!["lib".into()]),
                ("lib".into(), vec![]),
            ]),
            external_nodes: HashMap::new(),
        };
        HashPlanner::new(
            NxJson {
                named_inputs: None,
                max_cache_size: None,
            },
            &External::new(Arc::new(graph)),
        )
    }

    fn graph(lib_outputs: &[&str]) -> TaskGraph {
        task_graph(
            &[("lib:build", lib_outputs), ("app:build", &[])],
            &[("app:build", &["lib:build"])],
        )
    }

    fn plans(
        planner: &HashPlanner,
        ids: &[&str],
        graph: TaskGraph,
    ) -> HashMap<String, Vec<HashInstruction>> {
        planner
            .get_plans_materialized(ids.to_vec(), graph, None, &[])
            .unwrap()
    }

    /// What selection then the run do: plan every task, then some of them again.
    #[test]
    fn a_second_call_answers_as_a_fresh_planner_would() {
        let reused = planner();
        plans(&reused, &["lib:build", "app:build"], graph(&["dist/lib"]));
        assert_eq!(
            plans(&reused, &["app:build"], graph(&["dist/lib"])),
            plans(&planner(), &["app:build"], graph(&["dist/lib"]))
        );
        assert!(
            reused
                .plan_memo
                .begin(&graph(&["dist/lib"]), None, &[])
                .missing(&["app:build"])
                .is_empty()
        );
    }

    /// The consumer's plan embeds the producer's outputs, so it is planned again.
    #[test]
    fn a_changed_producer_output_is_planned_again() {
        let reused = planner();
        plans(&reused, &["lib:build", "app:build"], graph(&["dist/lib"]));
        let replanned = plans(&reused, &["app:build"], graph(&["dist/lib-v2"]));
        assert_eq!(
            replanned,
            plans(&planner(), &["app:build"], graph(&["dist/lib-v2"]))
        );
        assert!(replanned["app:build"].iter().any(|instruction| matches!(
            instruction,
            HashInstruction::TaskOutput(_, outputs) if outputs == &["dist/lib-v2"]
        )));
    }

    #[test]
    fn a_task_that_fails_to_plan_leaves_the_others_planned() {
        let planned = planner().get_plans_settled(
            vec!["lib:build", "gone:build"],
            &graph(&["dist/lib"]),
            None,
            &[],
        );
        assert!(planned.plans.contains_key("lib:build"));
        assert_eq!(
            planned.failed,
            HashMap::from([(
                "gone:build".to_string(),
                "Task with id 'gone:build' not found".to_string()
            )])
        );
    }
}

#[cfg(test)]
mod continuous_inputs_tests {
    use super::*;
    use crate::native::config::project::{InputDefinition, InputEntry};
    use crate::native::project_graph::hashing::{Project, Target};
    use crate::native::test_utils::{edges_to, task_graph};

    fn planner() -> HashPlanner {
        let project = |root: &str, target: &str, inputs| Project {
            root: root.into(),
            targets: HashMap::from([(
                target.into(),
                Target {
                    inputs: Some(inputs),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        let files = || InputEntry::Named("{projectRoot}/**/*".into());
        let graph = HashingProjectGraph {
            nodes: HashMap::from([
                (
                    "e2e".into(),
                    project("apps/e2e", "e2e", vec![files()].into()),
                ),
                (
                    "app".into(),
                    project(
                        "apps/app",
                        "serve",
                        vec![
                            files(),
                            InputEntry::Definition(InputDefinition::DependentTasksOutputFiles {
                                dependent_tasks_output_files: "**/*.js".into(),
                                transitive: None,
                            }),
                        ]
                        .into(),
                    ),
                ),
                (
                    "api".into(),
                    project("apps/api", "serve", vec![files()].into()),
                ),
                (
                    "lib".into(),
                    project("libs/lib", "build", vec![files()].into()),
                ),
            ]),
            dependencies: ["e2e", "app", "api", "lib"]
                .into_iter()
                .map(|project| (project.into(), vec![]))
                .collect(),
            external_nodes: HashMap::new(),
        };
        HashPlanner::new(
            NxJson {
                named_inputs: None,
                max_cache_size: None,
            },
            &External::new(Arc::new(graph)),
        )
    }

    fn graph(continuous: &[(&str, &[&str])], without_inputs: &[(&str, &[&str])]) -> TaskGraph {
        let mut graph = task_graph(
            &[
                ("e2e:e2e", &[]),
                ("app:serve", &[]),
                ("api:serve", &[]),
                ("lib:build", &["dist/libs/lib"]),
            ],
            &[("app:serve", &["lib:build"])],
        );
        graph.continuous_dependencies = continuous
            .iter()
            .map(|(id, deps)| (id.to_string(), edges_to(deps)))
            .collect();
        for (id, deps) in without_inputs {
            for edge in graph.continuous_dependencies.get_mut(*id).unwrap() {
                if deps.contains(&edge.id.as_str()) {
                    edge.inputs = Some(false);
                }
            }
        }
        graph
    }

    /// The projects whose files `e2e:e2e` hashes, and whether it is deferred.
    fn hashed(graph: TaskGraph) -> (Vec<String>, bool) {
        let plans = planner()
            .get_plans_internal(vec!["e2e:e2e"], &graph, None, &[])
            .unwrap();
        let mut projects: Vec<String> = plans.plans["e2e:e2e"]
            .ids()
            .iter()
            .filter_map(|id| match plans.pool.get(*id).value() {
                HashInstruction::ProjectFileSet(project, _) => Some(project.clone()),
                _ => None,
            })
            .collect();
        projects.sort();
        projects.dedup();
        (projects, plans.deferred.contains("e2e:e2e"))
    }

    #[test]
    fn a_continuous_dependency_contributes_its_inputs_and_its_servers() {
        assert_eq!(
            hashed(graph(
                &[("e2e:e2e", &["app:serve"]), ("app:serve", &["api:serve"])],
                &[],
            )),
            (vec!["api".into(), "app".into(), "e2e".into()], true)
        );
    }

    #[test]
    fn an_edge_without_inputs_contributes_nothing_through_it() {
        assert_eq!(
            hashed(graph(
                &[("e2e:e2e", &["app:serve"]), ("app:serve", &["api:serve"])],
                &[("e2e:e2e", &["app:serve"])],
            )),
            (vec!["e2e".into()], false)
        );
    }

    #[test]
    fn a_server_also_reached_with_inputs_still_contributes() {
        assert_eq!(
            hashed(graph(
                &[
                    ("e2e:e2e", &["app:serve", "api:serve"]),
                    ("app:serve", &["api:serve"]),
                ],
                &[("e2e:e2e", &["app:serve"])],
            )),
            (vec!["api".into(), "e2e".into()], false)
        );
    }

    #[test]
    fn a_server_can_opt_out_of_its_own_server() {
        assert_eq!(
            hashed(graph(
                &[("e2e:e2e", &["app:serve"]), ("app:serve", &["api:serve"])],
                &[("app:serve", &["api:serve"])],
            )),
            (vec!["app".into(), "e2e".into()], true)
        );
    }
}
