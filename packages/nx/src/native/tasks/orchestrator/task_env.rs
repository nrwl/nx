//! `getTaskSpecificEnv`: the env tasks hash and run with

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use super::invocation_ancestors::{self, serialize_invocation_ancestors};
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::types::Task;
use nx_dotenv::{DotEnvFiles, EnvVars, ROOT_DOT_ENV_FILES, Signature};

/// The host's `process.env` when the run started
#[derive(Clone, Default)]
pub struct ProcessEnv(pub Arc<HashMap<String, String>>);

impl ProcessEnv {
    /// Whether `key`, read as `process.env` does on this platform, is `value`
    pub fn is(&self, key: &str, value: &str) -> bool {
        read_env(&self.0, key, cfg!(windows))
            .ok()
            .flatten()
            .is_some_and(|v| v == value)
    }
}

/// `readEnv`: on Windows, also a name spelled in another case
pub(in crate::native::tasks::orchestrator) fn read_env<'e>(
    env: &'e HashMap<String, String>,
    name: &str,
    windows: bool,
) -> Result<Option<&'e String>, String> {
    if let Some(value) = env.get(name) {
        return Ok(Some(value));
    }
    if !windows {
        return Ok(None);
    }
    let upper = name.to_uppercase();
    let mut found = env.iter().filter(|(key, _)| key.to_uppercase() == upper);
    match (found.next(), found.next()) {
        (None, _) => Ok(None),
        (Some((_, value)), None) => Ok(Some(value)),
        // JS reads the first set, which a map doesn't keep
        _ => Err(format!("The env spells {name} in more than one case")),
    }
}

// The values may be secrets
impl std::fmt::Debug for ProcessEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ProcessEnv({} vars)", self.0.len())
    }
}

/// A task's env: what every task starts from, and what its dotenv files set
pub struct TaskEnv {
    base: Arc<HashMap<String, String>>,
    set: HashMap<String, String>,
}

impl EnvVars for TaskEnv {
    fn var(&self, key: &str) -> Option<&str> {
        self.set
            .get(key)
            .or_else(|| self.base.get(key))
            .map(String::as_str)
    }

    fn set_var(&mut self, key: &str, value: String) {
        self.set.insert(key.to_string(), value);
    }
}

impl TaskEnv {
    pub fn to_map(&self) -> HashMap<String, String> {
        let mut env = (*self.base).clone();
        env.extend(self.set.iter().map(|(k, v)| (k.clone(), v.clone())));
        env
    }
}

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

/// What picks a task's dotenv files
pub struct DotEnvTarget {
    pub project_root: Option<String>,
    /// `getOwnerTargetForTask`
    pub target: String,
    pub non_atomized_target: Option<String>,
    pub configuration: Option<String>,
}

impl DotEnvTarget {
    /// `owner` is the target that owns an atomized task's env, and its own
    pub fn new(task: &Task, owner: Option<&(String, Option<String>)>) -> Self {
        let (target, non_atomized_target) = owner
            .cloned()
            .unwrap_or_else(|| (task.target.target.clone(), None));
        Self {
            project_root: task.project_root.clone(),
            target,
            non_atomized_target,
            configuration: task.target.configuration.clone(),
        }
    }
}

/// `getEnvPathsForTask`: most specific first, the project's before the workspace's
fn env_paths(task: &DotEnvTarget) -> Vec<String> {
    let non_empty = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
    let non_atomized = non_empty(&task.non_atomized_target);
    let mut identifiers = vec![];
    if let Some(configuration) = non_empty(&task.configuration) {
        identifiers.push(format!("{}.{configuration}", task.target));
        if let Some(non_atomized) = &non_atomized {
            identifiers.push(format!("{non_atomized}.{configuration}"));
        }
        identifiers.push(configuration);
    }
    identifiers.push(task.target.clone());
    identifiers.extend(non_atomized);
    identifiers.push(String::new());
    [non_empty(&task.project_root), None]
        .into_iter()
        .flat_map(|root| {
            let dir = root.map(|r| format!("{r}/")).unwrap_or_default();
            identifiers
                .iter()
                .flat_map(move |id| {
                    if id.is_empty() {
                        vec![
                            format!("{dir}.env.local"),
                            format!("{dir}.local.env"),
                            format!("{dir}.env"),
                        ]
                    } else {
                        vec![
                            format!("{dir}.env.{id}.local"),
                            format!("{dir}.env.{id}"),
                            format!("{dir}.{id}.local.env"),
                            format!("{dir}.{id}.env"),
                        ]
                    }
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The env, with the stats of the root files it was read with
type RootUnloaded = (Vec<Option<Signature>>, Arc<HashMap<String, String>>);

/// Builds task envs off the core thread
pub struct TaskEnvs {
    root: PathBuf,
    env: ProcessEnv,
    files: Mutex<DotEnvFiles>,
    /// `getRootUnloadedEnv`, kept while the root files' stats match
    root_unloaded: Mutex<Option<RootUnloaded>>,
    /// Each task's `getTaskSpecificEnv`, from when it was first read
    by_task: Mutex<HashMap<TaskIdx, Result<Arc<TaskEnv>, String>>>,
}

impl TaskEnvs {
    pub fn new(root: PathBuf, env: ProcessEnv) -> Self {
        Self {
            root,
            files: Mutex::new(DotEnvFiles::new(&env.0)),
            env,
            root_unloaded: Mutex::default(),
            by_task: Mutex::default(),
        }
    }

    /// The env without the values Nx loaded from the root dotenv files on start
    fn root_unloaded(
        &self,
        files: &mut DotEnvFiles,
    ) -> anyhow::Result<Arc<HashMap<String, String>>> {
        let signature = DotEnvFiles::root_signature(&self.root);
        let mut kept = self.root_unloaded.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some(signature), Some((kept_signature, env))) = (&signature, kept.as_ref())
            && signature == kept_signature
        {
            return Ok(Arc::clone(env));
        }
        let mut env = (*self.env.0).clone();
        for file in ROOT_DOT_ENV_FILES {
            files.unload(&self.root.join(file), &mut env)?;
        }
        let env = Arc::new(env);
        if let Some(signature) = signature {
            *kept = Some((signature, Arc::clone(&env)));
        }
        Ok(env)
    }

    pub fn task_env(&self, task: &DotEnvTarget) -> anyhow::Result<TaskEnv> {
        let mut files = self.files.lock().unwrap_or_else(|e| e.into_inner());
        let mut env = TaskEnv {
            base: self.root_unloaded(&mut files)?,
            set: HashMap::new(),
        };
        if self.env.is("NX_LOAD_DOT_ENV_FILES", "true") {
            let paths: Vec<PathBuf> = env_paths(task).iter().map(|f| self.root.join(f)).collect();
            files.load(&paths, &mut env)?;
        }
        Ok(env)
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
    use crate::native::workspace::ignored_dotenv::is_dotenv_path;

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

    // `getEnvPathsForTask`'s results
    #[test]
    fn lists_env_files_as_get_env_paths_for_task_does() {
        assert_eq!(
            env_paths(&target(Some("apps/web"), Some("e2e"), Some("ci"))),
            [
                "apps/web/.env.e2e--a.ci.local",
                "apps/web/.env.e2e--a.ci",
                "apps/web/.e2e--a.ci.local.env",
                "apps/web/.e2e--a.ci.env",
                "apps/web/.env.e2e.ci.local",
                "apps/web/.env.e2e.ci",
                "apps/web/.e2e.ci.local.env",
                "apps/web/.e2e.ci.env",
                "apps/web/.env.ci.local",
                "apps/web/.env.ci",
                "apps/web/.ci.local.env",
                "apps/web/.ci.env",
                "apps/web/.env.e2e--a.local",
                "apps/web/.env.e2e--a",
                "apps/web/.e2e--a.local.env",
                "apps/web/.e2e--a.env",
                "apps/web/.env.e2e.local",
                "apps/web/.env.e2e",
                "apps/web/.e2e.local.env",
                "apps/web/.e2e.env",
                "apps/web/.env.local",
                "apps/web/.local.env",
                "apps/web/.env",
                ".env.e2e--a.ci.local",
                ".env.e2e--a.ci",
                ".e2e--a.ci.local.env",
                ".e2e--a.ci.env",
                ".env.e2e.ci.local",
                ".env.e2e.ci",
                ".e2e.ci.local.env",
                ".e2e.ci.env",
                ".env.ci.local",
                ".env.ci",
                ".ci.local.env",
                ".ci.env",
                ".env.e2e--a.local",
                ".env.e2e--a",
                ".e2e--a.local.env",
                ".e2e--a.env",
                ".env.e2e.local",
                ".env.e2e",
                ".e2e.local.env",
                ".e2e.env",
                ".env.local",
                ".local.env",
                ".env",
            ]
        );
        assert_eq!(
            env_paths(&target(None, None, Some(""))),
            [
                ".env.e2e--a.local",
                ".env.e2e--a",
                ".e2e--a.local.env",
                ".e2e--a.env",
                ".env.local",
                ".local.env",
                ".env",
                ".env.e2e--a.local",
                ".env.e2e--a",
                ".e2e--a.local.env",
                ".e2e--a.env",
                ".env.local",
                ".local.env",
                ".env",
            ]
        );
    }

    #[test]
    fn the_watch_recognizes_every_env_file() {
        let paths = env_paths(&target(Some("apps/web"), Some("e2e"), Some("ci")));
        // Only names below the workspace root nest
        let nested = env_paths(&target(Some("apps/web"), Some("e2e"), Some("ci/smoke")))
            .into_iter()
            .filter(|path| path.starts_with("apps/web/"));
        for path in paths.into_iter().chain(nested) {
            assert!(is_dotenv_path(std::path::Path::new(&path)), "{path}");
        }
    }

    fn envs(root: &std::path::Path, vars: &[(&str, &str)]) -> TaskEnvs {
        let env = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        TaskEnvs::new(root.to_path_buf(), ProcessEnv(Arc::new(env)))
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

    #[test]
    fn unloads_the_root_files_then_loads_the_tasks() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "ROOT=r\nSHARED=root").unwrap();
        std::fs::create_dir_all(dir.path().join("apps/web")).unwrap();
        std::fs::write(
            dir.path().join("apps/web/.env.build"),
            "SHARED=web\nOWN=$ROOT",
        )
        .unwrap();
        let envs = envs(
            dir.path(),
            &[
                ("ROOT", "r"),
                ("SHARED", "root"),
                ("SHELL_SET", "s"),
                ("NX_LOAD_DOT_ENV_FILES", "true"),
            ],
        );
        let web = DotEnvTarget {
            project_root: Some("apps/web".into()),
            target: "build".into(),
            non_atomized_target: None,
            configuration: None,
        };
        let mut env: Vec<_> = envs.task_env(&web).unwrap().to_map().into_iter().collect();
        env.sort();
        assert_eq!(
            env,
            [
                ("NX_LOAD_DOT_ENV_FILES", "true"),
                ("OWN", "r"),
                ("ROOT", "r"),
                ("SHARED", "web"),
                ("SHELL_SET", "s"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string()))
        );
    }

    #[test]
    fn reads_the_root_files_again_when_their_stats_change() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "A=1").unwrap();
        let envs = envs(dir.path(), &[("A", "1")]);
        let root = DotEnvTarget {
            project_root: None,
            target: "build".into(),
            non_atomized_target: None,
            configuration: None,
        };
        assert_eq!(envs.task_env(&root).unwrap().to_map(), HashMap::new());
        // A value the env no longer holds is not unloaded from it
        std::fs::write(dir.path().join(".env"), "A=22").unwrap();
        assert_eq!(
            envs.task_env(&root).unwrap().to_map(),
            HashMap::from([("A".into(), "1".into())])
        );
    }

    #[test]
    fn loads_no_task_files_unless_asked_to() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "ROOT=r").unwrap();
        std::fs::write(dir.path().join(".env.build"), "OWN=o").unwrap();
        let envs = envs(dir.path(), &[("ROOT", "r"), ("KEEP", "k")]);
        let build = DotEnvTarget {
            project_root: None,
            target: "build".into(),
            non_atomized_target: None,
            configuration: None,
        };
        let env = envs.task_env(&build).unwrap().to_map();
        assert_eq!(env, HashMap::from([("KEEP".into(), "k".into())]));
    }

    #[test]
    fn reads_env_names_case_insensitively_on_request() {
        let read = |env, name, windows| read_env(env, name, windows).map(|v| v.map(String::as_str));
        let env = HashMap::from([("Path".to_string(), "/bin".to_string())]);
        assert_eq!(read(&env, "Path", false), Ok(Some("/bin")));
        assert_eq!(read(&env, "PATH", false), Ok(None));
        assert_eq!(read(&env, "PATH", true), Ok(Some("/bin")));
        assert_eq!(read(&env, "HOME", true), Ok(None));
        let both = HashMap::from([
            ("Path".to_string(), "/bin".to_string()),
            ("path".to_string(), "/usr/bin".to_string()),
        ]);
        assert_eq!(
            read(&both, "PATH", true),
            Err("The env spells PATH in more than one case".into())
        );
    }
}
