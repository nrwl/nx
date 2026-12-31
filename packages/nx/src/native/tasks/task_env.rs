//! `getTaskSpecificEnv`: the env tasks hash and run with

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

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
pub(in crate::native::tasks) fn read_env<'e>(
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

/// Task envs read before the run, by task id
#[derive(Clone, Default)]
pub struct EnvsReadUpfront(pub Arc<HashMap<String, Arc<TaskEnv>>>);

impl std::fmt::Debug for EnvsReadUpfront {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "EnvsReadUpfront({} tasks)", self.0.len())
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

    /// `to_map`, without a copy when the dotenv files set nothing
    pub fn shared_map(&self) -> Arc<HashMap<String, String>> {
        if self.set.is_empty() {
            Arc::clone(&self.base)
        } else {
            Arc::new(self.to_map())
        }
    }

    pub fn identity(&self) -> TaskEnvIdentity {
        let mut set: Vec<_> = (self.set.iter())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        set.sort();
        TaskEnvIdentity {
            base: Arc::clone(&self.base),
            set,
        }
    }
}

/// Equal only for envs that hold the same variables. It keeps the base
/// alive, so a later base cannot take its address.
#[derive(Eq)]
pub struct TaskEnvIdentity {
    base: Arc<HashMap<String, String>>,
    set: Vec<(String, String)>,
}

impl PartialEq for TaskEnvIdentity {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.base, &other.base) && self.set == other.set
    }
}

impl std::hash::Hash for TaskEnvIdentity {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        Arc::as_ptr(&self.base).hash(state);
        self.set.hash(state);
    }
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

/// Builds task envs: the root dotenv files unloaded, then the task's own loaded
pub struct TaskEnvBuilder {
    root: PathBuf,
    env: ProcessEnv,
    files: Mutex<DotEnvFiles>,
    /// `getRootUnloadedEnv`, kept while the root files' stats match
    root_unloaded: Mutex<Option<RootUnloaded>>,
}

impl TaskEnvBuilder {
    pub fn new(root: PathBuf, env: ProcessEnv) -> Self {
        Self {
            root,
            files: Mutex::new(DotEnvFiles::new(&env.0)),
            env,
            root_unloaded: Mutex::default(),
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
}

#[cfg(test)]
mod tests {
    use super::*;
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

    fn envs(root: &std::path::Path, vars: &[(&str, &str)]) -> TaskEnvBuilder {
        let env = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        TaskEnvBuilder::new(root.to_path_buf(), ProcessEnv(Arc::new(env)))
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
