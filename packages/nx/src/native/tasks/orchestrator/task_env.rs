//! The env a task's process gets, and each task's `getTaskSpecificEnv` once read

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use super::invocation_ancestors::{self, serialize_invocation_ancestors};
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::task_env::TaskEnvBuilder;
pub(in crate::native::tasks::orchestrator) use crate::native::tasks::task_env::read_env;
pub use crate::native::tasks::task_env::{DotEnvTarget, EnvsReadUpfront, ProcessEnv, TaskEnv};
use crate::native::tasks::types::Task;

/// Where a fork under `NX_NATIVE_COMMAND_RUNNER=false` writes its own output
pub struct OutputPath<'a> {
    pub path: &'a str,
    pub stream_output: bool,
    pub capture_stderr: bool,
}

/// `getEnvVariablesForTask`: the env a task's process gets
pub fn child_env(
    env: &TaskEnv,
    task: &Task,
    hash: Option<&str>,
    overrides_hash: &str,
    workspace_root: &str,
    skip_nx_cache: bool,
    process_env: &ProcessEnv,
    output: Option<&OutputPath>,
) -> HashMap<String, String> {
    let host = &process_env.0;
    let mut res = env.to_map();
    let mut set = |key: &str, value: Option<String>| match value {
        Some(value) => res.insert(key.to_string(), value),
        None => res.remove(key),
    };
    // Which a task with an output path does not get
    let force_color = output.is_none().then(|| force_color_for_child(host));
    set("FORCE_COLOR", force_color);
    set("NX_WORKSPACE_ROOT", Some(workspace_root.to_string()));
    set("NX_SKIP_NX_CACHE", skip_nx_cache.then(|| "true".into()));
    set(
        invocation_ancestors::ENV_KEY,
        Some(serialize_invocation_ancestors(
            host,
            workspace_root,
            [(task.id.clone(), overrides_hash.to_string())],
        )),
    );
    set("NX_TASK_TARGET_PROJECT", Some(task.target.project.clone()));
    set("NX_TASK_TARGET_TARGET", Some(task.target.target.clone()));
    set(
        "NX_TASK_TARGET_CONFIGURATION",
        task.target.configuration.clone(),
    );
    set("NX_TASK_HASH", hash.map(str::to_string));
    set("LERNA_PACKAGE_NAME", Some(task.target.project.clone()));
    if task.target.target == "test" {
        set("NX_TERMINAL_CAPTURE_STDERR", Some("true".into()));
    }
    set("NX_TUI", Some("false".into()));
    match output {
        Some(output) => {
            set("NX_TERMINAL_OUTPUT_PATH", Some(output.path.into()));
            if output.capture_stderr {
                set("NX_TERMINAL_CAPTURE_STDERR", Some("true".into()));
            }
            if output.stream_output {
                set("NX_STREAM_OUTPUT", Some("true".into()));
            }
        }
        None => {
            for key in [
                "NX_TERMINAL_OUTPUT_PATH",
                "NX_STREAM_OUTPUT",
                "NX_PREFIX_OUTPUT",
            ] {
                res.remove(key);
            }
        }
    }
    for key in [
        "NX_SET_CLI",
        "NX_ORIGINAL_FORCE_COLOR",
        "NX_READY_SIGNAL_SOCKET",
        "NX_READY_SIGNAL_TASK",
        "NX_READY_URL",
    ] {
        res.remove(key);
    }
    res
}

/// `getEnvVariablesForBatchProcess`: the env a batch worker gets
pub fn batch_env(
    process_env: &ProcessEnv,
    workspace_root: &str,
    skip_nx_cache: bool,
) -> HashMap<String, String> {
    let host = &process_env.0;
    let mut res = (**host).clone();
    res.insert("FORCE_COLOR".into(), force_color_for_child(host));
    res.insert("NX_WORKSPACE_ROOT".into(), workspace_root.into());
    if skip_nx_cache {
        res.insert("NX_SKIP_NX_CACHE".into(), "true".into());
    } else {
        res.remove("NX_SKIP_NX_CACHE");
    }
    for key in [
        "NX_ORIGINAL_FORCE_COLOR",
        "NX_READY_SIGNAL_SOCKET",
        "NX_READY_SIGNAL_TASK",
        "NX_READY_URL",
    ] {
        res.remove(key);
    }
    res
}

// Windows reads env names in any case
pub(super) fn host_var<'a>(host: &'a HashMap<String, String>, key: &str) -> Option<&'a String> {
    read_env(host, key, cfg!(windows)).ok().flatten()
}

/// `getForceColorForChild`
fn force_color_for_child(host: &HashMap<String, String>) -> String {
    host_var(host, "FORCE_COLOR").cloned().unwrap_or_else(|| {
        if host_var(host, "NX_ORIGINAL_FORCE_COLOR").is_some_and(|v| v == "0") {
            "0".into()
        } else {
            "true".into()
        }
    })
}

/// Builds task envs off the core thread
pub struct TaskEnvs {
    builder: TaskEnvBuilder,
    /// Each task's `getTaskSpecificEnv`, from when it was first read
    by_task: Mutex<HashMap<TaskIdx, Result<Arc<TaskEnv>, String>>>,
}

impl TaskEnvs {
    pub fn new(root: PathBuf, env: ProcessEnv) -> Self {
        Self {
            builder: TaskEnvBuilder::new(root, env),
            by_task: Mutex::default(),
        }
    }

    /// Starts from envs read before the run, which `load` leaves as they are
    pub fn with(self, read: impl IntoIterator<Item = (TaskIdx, Arc<TaskEnv>)>) -> Self {
        for (task, env) in read {
            self.record(task, Ok(env));
        }
        self
    }

    pub fn task_env(&self, task: &DotEnvTarget) -> anyhow::Result<TaskEnv> {
        self.builder.task_env(task)
    }

    /// The tasks whose env has not been read yet
    pub fn missing(&self, tasks: &[TaskIdx]) -> Vec<TaskIdx> {
        let by_task = self.by_task.lock().unwrap_or_else(|e| e.into_inner());
        tasks
            .iter()
            .copied()
            .filter(|t| !by_task.contains_key(t))
            .collect()
    }

    /// Reads each task's env, keeping the first one read
    pub fn load(&self, targets: Vec<(TaskIdx, DotEnvTarget)>) {
        for (task, target) in targets {
            let env = self
                .task_env(&target)
                .map(Arc::new)
                .map_err(|e| e.to_string());
            self.record(task, env);
        }
    }

    pub fn record(&self, task: TaskIdx, env: Result<Arc<TaskEnv>, String>) {
        let mut by_task = self.by_task.lock().unwrap_or_else(|e| e.into_inner());
        by_task.entry(task).or_insert(env);
    }

    /// A task's env, once `load` read it
    pub fn get(&self, task: TaskIdx) -> Option<Result<Arc<TaskEnv>, String>> {
        let by_task = self.by_task.lock().unwrap_or_else(|e| e.into_inner());
        by_task.get(&task).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::tasks::types::TaskTarget;
    use nx_dotenv::EnvVars;

    fn target(
        project_root: Option<&str>,
        non_atomized_target: Option<&str>,
        configuration: Option<&str>,
    ) -> DotEnvTarget {
        DotEnvTarget {
            project_root: project_root.map(Into::into),
            target: "e2e--a".into(),
            non_atomized_target: non_atomized_target.map(Into::into),
            configuration: configuration.map(Into::into),
        }
    }

    #[test]
    fn builds_the_batch_env_as_get_env_variables_for_batch_process_does() {
        let host = |vars: &[(&str, &str)]| {
            ProcessEnv(Arc::new(
                vars.iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            ))
        };
        let env = batch_env(
            &host(&[
                ("KEEP", "1"),
                ("NX_ORIGINAL_FORCE_COLOR", "0"),
                ("NX_SKIP_NX_CACHE", "true"),
                ("NX_READY_URL", "http://x"),
            ]),
            "/ws",
            false,
        );
        assert_eq!(env.get("KEEP").map(String::as_str), Some("1"));
        assert_eq!(env.get("FORCE_COLOR").map(String::as_str), Some("0"));
        assert_eq!(
            env.get("NX_WORKSPACE_ROOT").map(String::as_str),
            Some("/ws")
        );
        for gone in [
            "NX_SKIP_NX_CACHE",
            "NX_ORIGINAL_FORCE_COLOR",
            "NX_READY_URL",
        ] {
            assert!(!env.contains_key(gone), "{gone}");
        }
        let env = batch_env(&host(&[("FORCE_COLOR", "2")]), "/ws", true);
        assert_eq!(env.get("FORCE_COLOR").map(String::as_str), Some("2"));
        assert_eq!(
            env.get("NX_SKIP_NX_CACHE").map(String::as_str),
            Some("true")
        );
    }

    fn envs(root: &std::path::Path, vars: &[(&str, &str)]) -> TaskEnvs {
        let env = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        TaskEnvs::new(root.to_path_buf(), ProcessEnv(Arc::new(env)))
    }

    #[test]
    fn keeps_an_env_read_before_the_run_over_the_one_it_would_read() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env.e2e--a"), "FROM=the-run").unwrap();
        let vars = [("NX_LOAD_DOT_ENV_FILES", "true")];
        let read_before = envs(dir.path(), &[("FROM", "before-the-run")])
            .task_env(&target(None, None, None))
            .unwrap();
        let (kept, read) = (TaskIdx::new(0), TaskIdx::new(1));

        let envs = envs(dir.path(), &vars).with([(kept, Arc::new(read_before))]);
        assert_eq!(envs.missing(&[kept, read]), [read]);
        envs.load(vec![
            (kept, target(None, None, None)),
            (read, target(None, None, None)),
        ]);

        let from = |task| {
            envs.get(task)
                .unwrap()
                .unwrap()
                .var("FROM")
                .map(str::to_string)
        };
        assert_eq!(from(kept).as_deref(), Some("before-the-run"));
        assert_eq!(from(read).as_deref(), Some("the-run"));
    }

    // What `getEnvVariablesForTask` gives a task with no output path
    #[test]
    fn child_env_sets_what_get_env_variables_for_task_does() {
        let dir = tempfile::tempdir().unwrap();
        let vars = [
            ("KEEP", "k"),
            (
                "NX_INVOCATION_ANCESTORS",
                r#"[{"workspaceRoot":"/ws","tasks":{"q:build":"o"}}]"#,
            ),
            ("NX_ORIGINAL_FORCE_COLOR", "0"),
            ("NX_SKIP_NX_CACHE", "true"),
            ("NX_TASK_TARGET_CONFIGURATION", "old"),
            ("NX_PREFIX_OUTPUT", "true"),
            ("NX_READY_SIGNAL_SOCKET", "/s"),
            ("NX_READY_SIGNAL_TASK", "a:serve"),
            ("NX_READY_URL", "http://x"),
        ];
        let process_env = ProcessEnv(Arc::new(
            vars.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        ));
        let env = envs(dir.path(), &vars)
            .task_env(&target(None, None, None))
            .unwrap();
        let task = Task {
            id: "p:test".into(),
            target: TaskTarget {
                project: "p".into(),
                target: "test".into(),
                configuration: None,
            },
            project_root: None,
            continuous: Some(false),
            parallelism: Some(true),
            cache: true,
            outputs: vec![],
            ..Default::default()
        };
        let mut want: HashMap<String, String> = [
            ("KEEP", "k"),
            ("FORCE_COLOR", "0"),
            ("NX_WORKSPACE_ROOT", "/ws"),
            ("NX_TASK_TARGET_PROJECT", "p"),
            ("NX_TASK_TARGET_TARGET", "test"),
            ("NX_TASK_HASH", "h"),
            ("LERNA_PACKAGE_NAME", "p"),
            ("NX_TERMINAL_CAPTURE_STDERR", "true"),
            ("NX_TUI", "false"),
        ]
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        want.insert(
            "NX_INVOCATION_ANCESTORS".into(),
            r#"[{"workspaceRoot":"/ws","tasks":{"q:build":"o"}},{"workspaceRoot":"/ws","tasks":{"p:test":"oh"}}]"#.into(),
        );
        assert_eq!(
            child_env(
                &env,
                &task,
                Some("h"),
                "oh",
                "/ws",
                false,
                &process_env,
                None
            ),
            want
        );
        want.insert("NX_SKIP_NX_CACHE".into(), "true".into());
        assert_eq!(
            child_env(
                &env,
                &task,
                Some("h"),
                "oh",
                "/ws",
                true,
                &process_env,
                None
            ),
            want
        );
        // With an output path, JS keeps the output flags it was given
        want.remove("FORCE_COLOR");
        want.insert("NX_PREFIX_OUTPUT".into(), "true".into());
        want.insert("NX_TERMINAL_OUTPUT_PATH".into(), "/out".into());
        let output = OutputPath {
            path: "/out",
            stream_output: true,
            capture_stderr: false,
        };
        let mut with_output = want.clone();
        with_output.insert("NX_STREAM_OUTPUT".into(), "true".into());
        assert_eq!(
            child_env(
                &env,
                &task,
                Some("h"),
                "oh",
                "/ws",
                true,
                &process_env,
                Some(&output)
            ),
            with_output
        );
        // A quiet one keeps an NX_STREAM_OUTPUT it inherited, as JS does
        let streamed = [("NX_STREAM_OUTPUT", "1")];
        let env = envs(dir.path(), &streamed)
            .task_env(&target(None, None, None))
            .unwrap();
        let process_env = ProcessEnv(Arc::new(HashMap::from([(
            "NX_STREAM_OUTPUT".to_string(),
            "1".to_string(),
        )])));
        let quiet = OutputPath {
            stream_output: false,
            ..output
        };
        let kept = |output| {
            child_env(
                &env,
                &task,
                Some("h"),
                "oh",
                "/ws",
                true,
                &process_env,
                output,
            )
        };
        assert_eq!(
            kept(Some(&quiet)).get("NX_STREAM_OUTPUT"),
            Some(&"1".into())
        );
        assert_eq!(kept(None).get("NX_STREAM_OUTPUT"), None);
    }
}
