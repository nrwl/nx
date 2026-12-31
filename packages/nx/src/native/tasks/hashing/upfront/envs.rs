use std::collections::HashMap;
use std::sync::Arc;

use crate::native::daemon::messages::SharedTaskEnvs;
use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::tasks::task_env::{DotEnvTarget, EnvsReadUpfront, TaskEnv, TaskEnvBuilder};
use crate::native::tasks::types::Task;

/// `getTaskSpecificEnv` of each task to plan, with equal envs held as one map.
/// It has none for a task whose env could not be built: the run builds that
/// env again and fails that task alone.
pub(super) struct EnvsOfTasksToPlan {
    envs: Vec<Arc<TaskEnv>>,
    /// Each of `envs` as one map, which hashing reads
    maps: Vec<Arc<HashMap<String, String>>>,
    map_of: HashMap<String, usize>,
}

impl EnvsOfTasksToPlan {
    pub fn build(
        tasks_to_plan: &[&Task],
        project_graph: &HashingProjectGraph,
        builder: &TaskEnvBuilder,
    ) -> Self {
        let (mut envs, mut maps) = (vec![], vec![]);
        let mut map_of = HashMap::with_capacity(tasks_to_plan.len());
        let mut seen = HashMap::new();
        for task in tasks_to_plan {
            let owner = project_graph
                .env_owner_target(task)
                .map(|(target, non_atomized)| (target, Some(non_atomized)));
            let Ok(env) = builder.task_env(&DotEnvTarget::new(task, owner.as_ref())) else {
                continue;
            };
            let index = *seen.entry(env.identity()).or_insert_with(|| {
                maps.push(env.shared_map());
                envs.push(Arc::new(env));
                maps.len() - 1
            });
            map_of.insert(task.id.clone(), index);
        }
        Self { envs, maps, map_of }
    }

    /// The env of each task to plan, for the run to start it with
    pub fn by_task(&self) -> EnvsReadUpfront {
        let env_of = |(id, &index): (&String, &usize)| (id.clone(), Arc::clone(&self.envs[index]));
        EnvsReadUpfront(Arc::new(self.map_of.iter().map(env_of).collect()))
    }

    pub fn of(&self, task_id: &str) -> Option<&HashMap<String, String>> {
        self.map_of.get(task_id).map(|&index| &*self.maps[index])
    }

    /// `shareTaskEnvs`, for a request to the daemon
    pub fn shared(&self) -> SharedTaskEnvs {
        let index_of = |(id, &index): (&String, &usize)| (id.clone(), index as u32);
        SharedTaskEnvs {
            envs: self.maps.iter().map(|map| (**map).clone()).collect(),
            env_index_by_task: self.map_of.iter().map(index_of).collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::task_env::ProcessEnv;
    use crate::native::test_utils::{graph_of_roots, task_graph};
    use nx_dotenv::EnvVars;

    #[test]
    fn tasks_with_the_same_env_share_one_map() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("apps/app")).unwrap();
        std::fs::write(root.path().join("apps/app/.env.build"), "ONLY_BUILD=1").unwrap();
        let mut graph = task_graph(
            &[("app:build", &[]), ("app:test", &[]), ("lib:test", &[])],
            &[],
        );
        for task in graph.tasks.values_mut() {
            let project = &task.target.project;
            task.project_root = Some(format!("{}s/{project}", &project[..3]));
        }
        let host = HashMap::from([
            ("NX_LOAD_DOT_ENV_FILES".to_string(), "true".to_string()),
            ("HOST".to_string(), "1".to_string()),
        ]);
        let builder = TaskEnvBuilder::new(root.path().into(), ProcessEnv(Arc::new(host)));
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let projects = graph_of_roots(&[("app", "apps/app"), ("lib", "libs/lib")]);
        let envs = EnvsOfTasksToPlan::build(&tasks, &projects, &builder);

        assert_eq!(envs.maps.len(), 2);
        assert!(std::ptr::eq(
            envs.of("app:test").unwrap(),
            envs.of("lib:test").unwrap()
        ));
        assert_eq!(envs.of("app:build").unwrap()["ONLY_BUILD"], "1");
        assert_eq!(envs.of("app:build").unwrap()["HOST"], "1");
        assert!(!envs.of("app:test").unwrap().contains_key("ONLY_BUILD"));
        assert!(envs.of("gone:test").is_none());

        let by_task = envs.by_task().0;
        assert_eq!(by_task.len(), 3);
        assert_eq!(by_task["app:build"].var("ONLY_BUILD"), Some("1"));
        assert!(Arc::ptr_eq(&by_task["app:test"], &by_task["lib:test"]));
    }

    #[test]
    fn a_task_whose_env_cannot_be_built_is_the_only_one_without_an_env() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("apps/app")).unwrap();
        std::fs::write(root.path().join("apps/app/.env"), "A=1").unwrap();
        std::fs::write(root.path().join("apps/app/.env.vault"), "").unwrap();
        let mut graph = task_graph(&[("app:build", &[]), ("lib:build", &[])], &[]);
        for task in graph.tasks.values_mut() {
            let project = &task.target.project;
            task.project_root = Some(format!("{}s/{project}", &project[..3]));
        }
        let host = HashMap::from([
            ("NX_LOAD_DOT_ENV_FILES".to_string(), "true".to_string()),
            ("DOTENV_KEY".to_string(), "k".to_string()),
        ]);
        let builder = TaskEnvBuilder::new(root.path().into(), ProcessEnv(Arc::new(host)));
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let projects = graph_of_roots(&[("app", "apps/app"), ("lib", "libs/lib")]);
        let envs = EnvsOfTasksToPlan::build(&tasks, &projects, &builder);

        assert!(envs.of("app:build").is_none());
        assert_eq!(envs.of("lib:build").unwrap()["DOTENV_KEY"], "k");
        assert!(envs.by_task().0.keys().eq(["lib:build"]));
    }
}
