use indexmap::IndexMap;
use std::fmt::Formatter;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::{collections::HashMap, fmt, ptr};

use crate::native::glob::partition_glob;
use dashmap::DashMap;
use napi::{
    bindgen_prelude::{ToNapiValue, check_status},
    sys,
};

/// A representation of the invocation of an Executor
#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    /// Unique ID
    pub id: String,
    /// Details about which project, target, and configuration to run.
    pub target: TaskTarget,
    /// Overrides for the configured options of the target
    #[napi(ts_type = "Record<string, unknown>")]
    pub overrides: serde_json::Value,
    /// The outputs the task may produce
    pub outputs: Vec<String>,
    /// Root of the project the task belongs to
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_root: Option<String>,
    /// Hash of the task which is used for caching.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    /// Details about the composition of the hash
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash_details: Option<TaskHashDetails>,
    /// Unix timestamp of when a Batch Task starts
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<i64>,
    /// Unix timestamp of when a Batch Task ends
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_time: Option<i64>,
    /// Determines if a given task should be cacheable.
    pub cache: bool,
    /// Determines if a given task should be parallelizable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallelism: Option<bool>,
    /// This denotes if the task runs continuously
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuous: Option<bool>,
    /// The target's Ultracache settings, if declared
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ultracache: Option<TaskUltracacheSettings>,
}

/// How a target's tasks participate in Ultracache. Nx Cloud only: nothing in
/// the OSS runner records or applies IO, so every mode behaves as `Off` without
/// it.
#[napi(string_enum = "lowercase")]
#[derive(Default, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UltracacheMode {
    /// Record IO and let the recording stand in for the target's declared
    /// inputs and outputs. The default.
    #[default]
    On,
    /// Record IO and report undeclared reads and writes, but hash and cache
    /// from what the target declared.
    Warn,
    /// Reserved for failing the task on an undeclared read or write. Nothing
    /// enforces that per target yet, so it behaves as `Warn` today.
    Error,
    /// Record nothing, so no report is produced and nothing is applied.
    Off,
}

/// Ultracache settings of a task's target
#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUltracacheSettings {
    /// How this target's tasks participate. Defaults to `on`.
    #[napi(ts_type = "'on' | 'warn' | 'error' | 'off'")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<UltracacheMode>,
    /// Collect successful stat metadata accesses as inputs. Defaults to `false`.
    /// Missing-path probes are tracked independently of this setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collect_stats: Option<bool>,
    /// Workspace-relative glob patterns for reads that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_reads: Option<Vec<String>>,
    /// Workspace-relative glob patterns for writes that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_writes: Option<Vec<String>>,
    /// Hash recorded reads of unstable files too: those `.gitignore` or
    /// `.nxignore` exclude, such as dependency outputs. Defaults to the
    /// recording's setting, or `true` when the recording omits it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_unstable_files: Option<bool>,
    /// Never hash the folder state of the task's project beside its
    /// Ultracache configuration, even when Nx Cloud asks for it. For projects
    /// where files come and go without changing what the task does. Defaults
    /// to `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_folder_state_hash: Option<bool>,
}

impl Task {
    /// Build a Task for the given project + target. The id is derived as
    /// `{project}:{target}`, matching the formula used by the TS task graph
    /// builder in `tasks-runner/create-task-graph.ts`.
    pub fn new(project: impl Into<String>, target: impl Into<String>) -> Self {
        let project = project.into();
        let target = target.into();
        let id = format!("{project}:{target}");
        Task {
            id,
            target: TaskTarget {
                project,
                target,
                configuration: None,
            },
            ..Default::default()
        }
    }

    pub fn with_project_root(mut self, project_root: impl Into<String>) -> Self {
        self.project_root = Some(project_root.into());
        self
    }

    pub fn with_outputs(mut self, outputs: Vec<String>) -> Self {
        self.outputs = outputs;
        self
    }

    pub fn with_continuous(mut self, continuous: bool) -> Self {
        self.continuous = Some(continuous);
        self
    }

    /// Whether this task may run in parallel with others. Defaults to `true`
    /// when unset, matching `create-task-graph.ts` (`parallelism ?? true`).
    pub fn is_parallelizable(&self) -> bool {
        self.parallelism.unwrap_or(true)
    }
}

/// Details about the composition of a task's hash
#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskHashDetails {
    /// Command of the task
    pub command: String,
    /// Hashes of inputs used in the hash
    pub nodes: HashMap<String, String>,
    /// Hashes of implicit dependencies which are included in the hash
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implicit_deps: Option<HashMap<String, String>>,
    /// Hash of the runtime environment which the task was executed
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<HashMap<String, String>>,
}

#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TaskTarget {
    /// The project for which the task belongs to
    pub project: String,
    /// The target name which the task should invoke
    pub target: String,
    /// The configuration of the target which the task invokes
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<String>,
}

/// Windows reports a crash as an unsigned code past `i32::MAX`. It wraps, as
/// it does when napi converts the number.
fn exit_code<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<i32, D::Error> {
    <i64 as serde::Deserialize>::deserialize(deserializer).map(|code| code as i32)
}

/// The result of a completed Task.
///
/// Task timing information (start and end timestamps) is available
/// on the Task object itself via `Task.startTime` and `Task.endTime`.
#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    pub task: Task,
    #[napi(
        ts_type = "'success' | 'failure' | 'skipped' | 'stopped' | 'local-cache-kept-existing' | 'local-cache' | 'remote-cache'"
    )]
    pub status: String,
    #[serde(deserialize_with = "exit_code")]
    pub code: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_output: Option<String>,
}

// Nx Cloud decodes this shape by `TASK_GRAPH_FORMAT` in `nx-cloud-internals.ts`; bump it when the shape changes.
/// An edge from a task to one of the tasks it depends on
#[napi(object)]
#[derive(Default, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskGraphEdge {
    /// ID of the task depended on
    pub id: String,
    /// What the dependent waits for on a continuous dependency. Defaults to `started`.
    #[napi(ts_type = "'started' | 'ready'")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_for: Option<String>,
    /// `false` on a continuous dependency whose inputs the dependent does not hash
    #[napi(ts_type = "false")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inputs: Option<bool>,
}

// Nx Cloud decodes this shape by `TASK_GRAPH_FORMAT` in `nx-cloud-internals.ts`; bump it when the shape changes.
/// Graph of Tasks to be executed
#[napi(object)]
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskGraph {
    /// IDs of Tasks which do not have any dependencies and are thus ready to execute immediately
    pub roots: Vec<String>,
    /// Map of Task IDs to Tasks
    pub tasks: IndexMap<String, Task>,
    /// Map of Task IDs to the edges to tasks which the task depends on
    pub dependencies: HashMap<String, Vec<TaskGraphEdge>>,
    pub continuous_dependencies: HashMap<String, Vec<TaskGraphEdge>>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Clone)]
pub enum CwdMode {
    Absolute,
    Relative,
}

/// Payload of `HashInstruction::JsonFileSet`. Boxed in the enum: inlined, its
/// four fields would nearly double the size of every HashInstruction in every
/// task's plan, whether or not json inputs are used.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Clone)]
pub struct JsonFileSetInput {
    pub project_name: Option<String>,
    pub json_path: String,
    pub fields: Option<Vec<String>>,
    pub exclude_fields: Option<Vec<String>>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Clone)]
pub enum HashInstruction {
    WorkspaceFileSet(Vec<String>),
    Runtime(String),
    Environment(String),
    Cwd(CwdMode),
    /// Globs filtered against one project's tracked files.
    ProjectFileSet(String, Vec<String>),
    /// Workspace-relative globs expanded against the disk, so gitignored and
    /// generated files count: a project's `includeIgnored` globs, or the
    /// reads in the Ultracache configuration of a task whose target leaves
    /// `includeUnstableFiles` on. The project is not part of
    /// it: the same globs read the same files wherever they were declared.
    /// `project_roots` keep each glob out of projects nested below the one it
    /// reads from; they follow from the globs, see `scope_roots`.
    IgnoredFileSet {
        globs: Arc<[Arc<str>]>,
        project_roots: Vec<String>,
        /// Read by the task per its Ultracache configuration, not declared.
        from_ultracache: bool,
    },
    ProjectConfiguration(String),
    TsConfiguration(String),
    TaskOutput(String, Vec<String>),
    External(String),
    AllExternalDependencies,
    JsonFileSet(Box<JsonFileSetInput>),
    /// Digest of the Ultracache configuration a task's plan was built from, so its
    /// hash moves when its own observations do. Hashed as the text `Display`
    /// renders, which also keeps it from colliding with a native key.
    UltracacheConfiguration(String),
    /// The folder state under a normalized workspace-relative folder (`.`
    /// for the workspace root): for each folder of the file map's files under
    /// it, minus those of projects nested below it, the kinds of files
    /// directly in it (see `hashers::hash_folder_state`). Added beside an
    /// Ultracache configuration with the task's project root, so a new kind of
    /// file the recorded globs miss still changes the task's hash. Build it
    /// with `folder_state`.
    FolderState(String),
}

pub type InstructionFlags = u16;

/// See `HashInstruction::flags`. The bits within `CLASSES` hold exactly one
/// class, the instruction's class in a `Plan`; the bits above it are extras.
pub(crate) mod flag {
    use super::InstructionFlags;

    pub const OTHER: InstructionFlags = 1;
    pub const TRACKED: InstructionFlags = 2;
    pub const TS: InstructionFlags = 4;
    pub const JSON: InstructionFlags = 8;
    pub const OUTPUT: InstructionFlags = 16;
    pub const DECLARED_DISK: InstructionFlags = 32;
    pub const RECORDED_DISK: InstructionFlags = 64;
    pub const ABSOLUTE_CWD: InstructionFlags = 128;
    pub const EXTERNAL: InstructionFlags = 256;
    pub const CLASSES: InstructionFlags = 511;
    pub const ULTRACACHE_CONFIGURATION: InstructionFlags = 512;
    /// Hashes to a value that depends on the task's env.
    pub const ENV_DEPENDENT: InstructionFlags = 1024;
}

/// Hashed into every task regardless of its inputs (see `HashPlanner::get_plans_internal`).
pub(crate) const ALWAYS_ON_WORKSPACE_FILES: [&str; 3] = [
    "{workspaceRoot}/nx.json",
    "{workspaceRoot}/.gitignore",
    "{workspaceRoot}/.nxignore",
];

/// Append-only interner for hash instructions. Plans store `u32` ids into the
/// pool, so each unique instruction is materialized once per planner instance
/// instead of once per task that references it.
#[derive(Default)]
pub struct InstructionPool {
    ids: DashMap<HashInstruction, u32, hashbrown::hash_map::DefaultHashBuilder>,
    items: DashMap<u32, HashInstruction>,
    /// Split brace alternatives, declared globs and records from different
    /// handles can all produce the same text in otherwise distinct groups.
    disk_globs: DashMap<Arc<str>, (), hashbrown::hash_map::DefaultHashBuilder>,
    /// Compact display labels shared by every task that references the instruction.
    labels: DashMap<u32, Arc<str>>,
    flags: DashMap<u32, InstructionFlags>,
    next_id: AtomicU32,
}

impl InstructionPool {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the id for the instruction, allocating one on first sight.
    /// Value-equal instructions always intern to the same id, so sorting a
    /// plan's ids and deduping is equivalent to value-level dedup.
    pub fn intern(&self, mut instruction: HashInstruction) -> u32 {
        if let Some(id) = self.ids.get(&instruction) {
            return *id;
        }
        if let HashInstruction::IgnoredFileSet { globs, .. } = &mut instruction {
            for glob in Arc::make_mut(globs) {
                // Most globs are already pooled; `entry` would write-lock their shard.
                let pooled = self.disk_globs.get(glob).map(|hit| hit.key().clone());
                *glob = pooled.unwrap_or_else(|| {
                    self.disk_globs
                        .entry(glob.clone())
                        .or_insert(())
                        .key()
                        .clone()
                });
            }
        }
        match self.ids.entry(instruction) {
            dashmap::mapref::entry::Entry::Occupied(existing) => *existing.get(),
            dashmap::mapref::entry::Entry::Vacant(vacant) => {
                let id = self.next_id.fetch_add(1, Ordering::Relaxed);
                self.items.insert(id, vacant.key().clone());
                self.labels.insert(id, Arc::from(vacant.key().label()));
                self.flags.insert(id, vacant.key().flags());
                vacant.insert(id);
                id
            }
        }
    }

    /// Whether an Ultracache configuration replaces this instruction: every declared
    /// fileset (`includeIgnored` ones too), TsConfiguration unless the root
    /// tsconfig was read, and a JSON input unless `read` says its file was.
    pub fn replaced_by_configuration(
        &self,
        id: u32,
        keep_tsconfig: bool,
        read: impl Fn(&str) -> bool,
    ) -> bool {
        let flags = self.flags(id);
        // The configuration's own reads are filesets too; the caller keeps those.
        if flags & (flag::TRACKED | flag::DECLARED_DISK | flag::RECORDED_DISK) != 0 {
            return true;
        }
        if flags & flag::TS != 0 {
            return !keep_tsconfig;
        }
        if flags & flag::JSON == 0 {
            return false;
        }
        let instruction = self.get(id);
        let HashInstruction::JsonFileSet(json) = &*instruction else {
            unreachable!("only a JsonFileSet is flagged JSON")
        };
        let glob = json
            .json_path
            .strip_prefix("{workspaceRoot}/")
            .unwrap_or(&json.json_path);
        match partition_glob(glob) {
            (path, None) => !read(&path),
            _ => !read(glob),
        }
    }

    pub(super) fn id_of(&self, instruction: &HashInstruction) -> Option<u32> {
        self.ids.get(instruction).map(|id| *id)
    }

    pub fn get(&self, id: u32) -> dashmap::mapref::one::Ref<'_, u32, HashInstruction> {
        self.items
            .get(&id)
            .expect("instruction ids are only handed out by intern()")
    }

    pub fn label(&self, id: u32) -> Arc<str> {
        self.labels
            .get(&id)
            .expect("instruction ids are only handed out by intern()")
            .clone()
    }

    pub fn flags(&self, id: u32) -> InstructionFlags {
        *self
            .flags
            .get(&id)
            .expect("instruction ids are only handed out by intern()")
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }
}

/// Hash plans as pool-interned instruction ids, plus the pool that resolves
/// them. This is what crosses from the HashPlanner to the TaskHasher.
pub struct HashPlans {
    pub pool: Arc<InstructionPool>,
    pub plans: HashMap<String, super::hashing::plan::Plan>,
    /// Tasks the up-front batch leaves out: they read a dependent task's
    /// outputs, the directory a disk-backed fileset of theirs reads from
    /// contains, or sits inside, an output a task they depend on declares, or
    /// they hash their absolute cwd.
    pub deferred: std::collections::HashSet<String>,
    /// Each task that failed to plan, with its error
    pub failed: HashMap<String, String>,
}

/// Entries above which a disk-backed group's label lists only its first
/// positives and counts the rest. An Ultracache group can run to thousands.
pub const COMPACT_FILES_LABEL_ABOVE: usize = 8;

impl HashInstruction {
    /// The folder state under `root`, a project root as the project graph
    /// spells it: no trailing `/`, and `.` for the workspace root.
    pub fn folder_state(root: &str) -> Self {
        HashInstruction::FolderState(crate::native::project_graph::utils::normalize_project_root(
            root,
        ))
    }

    /// An `IgnoredFileSet` that no project scopes.
    pub fn ignored_files(globs: Vec<String>) -> Self {
        HashInstruction::IgnoredFileSet {
            globs: globs.into_iter().map(Arc::from).collect(),
            project_roots: Vec::new(),
            from_ultracache: false,
        }
    }

    /// No wildcard arm, so a new variant does not compile until it is classified.
    pub fn flags(&self) -> InstructionFlags {
        use HashInstruction::*;
        let (class, extra) = match self {
            WorkspaceFileSet(_) | ProjectFileSet(..) => (flag::TRACKED, 0),
            TsConfiguration(_) => (flag::TS, 0),
            JsonFileSet(_) => (flag::JSON, 0),
            TaskOutput(..) => (flag::OUTPUT, 0),
            Cwd(CwdMode::Absolute) => (flag::ABSOLUTE_CWD, 0),
            IgnoredFileSet {
                from_ultracache: true,
                ..
            } => (flag::RECORDED_DISK, 0),
            IgnoredFileSet { .. } => (flag::DECLARED_DISK, 0),
            Runtime(_) | Environment(_) => (flag::OTHER, flag::ENV_DEPENDENT),
            UltracacheConfiguration(_) => (flag::OTHER, flag::ULTRACACHE_CONFIGURATION),
            External(_) => (flag::EXTERNAL, 0),
            Cwd(CwdMode::Relative)
            | ProjectConfiguration(_)
            | AllExternalDependencies
            | FolderState(_) => (flag::OTHER, 0),
        };
        class | extra
    }

    /// What hash details name this instruction: its Display, except that a
    /// large disk-backed group lists its first positives and counts the rest.
    /// Not unique, even within a task: a task hash folds instructions that
    /// share a label into one entry.
    pub fn label(&self) -> String {
        match self {
            HashInstruction::IgnoredFileSet { globs, .. }
                if globs.len() > COMPACT_FILES_LABEL_ABOVE =>
            {
                let (negations, positives): (Vec<_>, Vec<_>) =
                    globs.iter().partition(|glob| glob.starts_with('!'));
                let shown = positives.len().min(COMPACT_FILES_LABEL_ABOVE);
                let mut counts = Vec::new();
                if positives.len() > shown {
                    counts.push(format!("+{} more", positives.len() - shown));
                }
                if !negations.is_empty() {
                    counts.push(format!("+{} excluded", negations.len()));
                }
                let listed: Vec<&str> = positives[..shown].iter().map(|g| g.as_ref()).collect();
                match counts.is_empty() {
                    true => format!("files:[{}]", listed.join(",")),
                    false => format!("files:[{} ({})]", listed.join(","), counts.join(", ")),
                }
            }
            _ => self.to_string(),
        }
    }
}

impl ToNapiValue for HashInstruction {
    unsafe fn to_napi_value(
        env: napi::sys::napi_env,
        val: Self,
    ) -> napi::Result<napi::sys::napi_value> {
        let mut ptr = ptr::null_mut();

        let val = val.to_string();

        check_status!(
            unsafe {
                sys::napi_create_string_utf8(
                    env,
                    val.as_ptr() as *const _,
                    val.len() as isize,
                    &mut ptr,
                )
            },
            "Failed to convert rust `String` into napi `string`"
        )?;

        Ok(ptr)
    }
}

impl fmt::Display for CwdMode {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            CwdMode::Absolute => write!(f, "absolute"),
            CwdMode::Relative => write!(f, "relative"),
        }
    }
}

impl fmt::Display for HashInstruction {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}",
            match self {
                HashInstruction::AllExternalDependencies => "AllExternalDependencies".to_string(),
                HashInstruction::ProjectFileSet(project_name, file_set) => {
                    format!("{project_name}:{}", file_set.join(","))
                }
                HashInstruction::IgnoredFileSet { globs, .. } =>
                    format!("files:[{}]", globs.join(",")),
                HashInstruction::WorkspaceFileSet(file_set) =>
                    format!("workspace:[{}]", file_set.join(",")),
                HashInstruction::Runtime(runtime) => format!("runtime:{}", runtime),
                HashInstruction::Environment(env) => format!("env:{}", env),
                HashInstruction::Cwd(mode) => format!("cwd:{}", mode),
                HashInstruction::TaskOutput(task_output, dep_outputs) => {
                    let dep_outputs = dep_outputs.join(",");
                    format!("{task_output}:{dep_outputs}")
                }
                HashInstruction::External(external) => external.to_string(),
                HashInstruction::UltracacheConfiguration(digest) => {
                    format!("io-snapshot:{digest}")
                }
                HashInstruction::ProjectConfiguration(project_name) => {
                    format!("{project_name}:ProjectConfiguration")
                }
                HashInstruction::FolderState(root) => format!("folder-state:{root}"),
                HashInstruction::TsConfiguration(project_name) => {
                    format!("{project_name}:TsConfig")
                }
                HashInstruction::JsonFileSet(json) => {
                    let prefix = json
                        .project_name
                        .as_deref()
                        .map(|p| format!("{p}:"))
                        .unwrap_or_default();
                    let fields_str = json
                        .fields
                        .as_ref()
                        .map(|f| format!("[{}]", f.join(",")))
                        .unwrap_or_default();
                    let exclude_str = json
                        .exclude_fields
                        .as_ref()
                        .map(|f| format!("![{}]", f.join(",")))
                        .unwrap_or_default();
                    format!("{prefix}json:{}{fields_str}{exclude_str}", json.json_path)
                }
            }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_windows_crash_code_as_napi_does() {
        let result = |code: u32| {
            serde_json::from_value::<TaskResult>(serde_json::json!({
                "task": {
                    "id": "a:b",
                    "target": { "project": "a", "target": "b" },
                    "overrides": {},
                    "outputs": [],
                    "cache": false,
                },
                "status": "failure",
                "code": code,
            }))
            .unwrap()
            .code
        };
        assert_eq!(result(1), 1);
        assert_eq!(result(0xC000_0005), 0xC000_0005_u32 as i32);
    }

    #[test]
    fn label_folds_a_large_disk_backed_group_and_keeps_small_ones_verbatim() {
        let small = HashInstruction::ignored_files(vec!["a".into(), "!b".into()]);
        assert_eq!(small.label(), small.to_string());
        let mut globs: Vec<String> = (0..3).map(|i| format!("libs/p/f{i}.ts")).collect();
        globs.extend((0..7).map(|i| format!("!libs/p/n{i}.ts")));
        assert_eq!(
            HashInstruction::ignored_files(globs).label(),
            "files:[libs/p/f0.ts,libs/p/f1.ts,libs/p/f2.ts (+7 excluded)]"
        );
        let globs: Vec<String> = (0..20).map(|i| format!("libs/p/f{i}.ts")).collect();
        let big = HashInstruction::ignored_files(globs.clone());
        let label = big.label();
        assert!(label.ends_with("libs/p/f7.ts (+12 more)]"), "{label}");
        let tracked = HashInstruction::ProjectFileSet("p".into(), globs);
        assert_eq!(tracked.label(), tracked.to_string());
        let pool = InstructionPool::new();
        let id = pool.intern(big.clone());
        assert_eq!(&*pool.label(id), label.as_str());
        assert_eq!(pool.get(id).to_string(), big.to_string());
    }

    #[test]
    fn the_configuration_digest_renders_with_its_prefix_and_interns_by_value() {
        let pool = InstructionPool::new();
        let a = pool.intern(HashInstruction::UltracacheConfiguration("abc".into()));
        let b = pool.intern(HashInstruction::UltracacheConfiguration("abc".into()));
        let c = pool.intern(HashInstruction::UltracacheConfiguration("def".into()));
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(&*pool.label(a), "io-snapshot:abc");
        // Filesets, disk-backed ones included, are replaced by a configuration; the
        // digest is not.
        let fileset = pool.intern(HashInstruction::ProjectFileSet(
            "p".into(),
            vec!["p/**/*".into()],
        ));
        let group = pool.intern(HashInstruction::ignored_files(vec![
            "p/a.ts".into(),
            "!p/**/*.spec.ts".into(),
        ]));
        let unread = |_: &str| false;
        assert!(pool.replaced_by_configuration(fileset, true, unread));
        assert!(pool.replaced_by_configuration(group, true, unread));
        assert!(!pool.replaced_by_configuration(a, true, unread));
        let ts = pool.intern(HashInstruction::TsConfiguration("p".into()));
        assert!(pool.replaced_by_configuration(ts, false, unread));
        assert!(!pool.replaced_by_configuration(ts, true, unread));
        let json = pool.intern(HashInstruction::JsonFileSet(Box::new(JsonFileSetInput {
            project_name: None,
            json_path: "p/package.json".into(),
            fields: Some(vec!["version".into()]),
            exclude_fields: None,
        })));
        assert!(pool.replaced_by_configuration(json, true, unread));
        assert!(!pool.replaced_by_configuration(json, true, |path| path == "p/package.json"));
        // A resolved path is an escaped glob; the read is checked against the file it names.
        let escaped = pool.intern(HashInstruction::JsonFileSet(Box::new(JsonFileSetInput {
            project_name: Some("p".into()),
            json_path: r"p/\(g\)/package.json".into(),
            fields: None,
            exclude_fields: None,
        })));
        assert!(
            !pool.replaced_by_configuration(escaped, true, |path| path == "p/(g)/package.json")
        );
        let workspace = pool.intern(HashInstruction::JsonFileSet(Box::new(JsonFileSetInput {
            project_name: None,
            json_path: r"{workspaceRoot}/tools/\[s\]/package.json".into(),
            fields: None,
            exclude_fields: None,
        })));
        assert!(pool.replaced_by_configuration(workspace, true, unread));
        assert!(
            !pool.replaced_by_configuration(workspace, true, |path| path
                == "tools/[s]/package.json")
        );
    }

    #[test]
    fn the_folder_state_renders_its_folder_and_is_never_replaced() {
        let pool = InstructionPool::new();
        let id = pool.intern(HashInstruction::folder_state("libs/app/"));
        assert_eq!(&*pool.label(id), "folder-state:libs/app");
        assert_eq!(
            HashInstruction::folder_state(""),
            HashInstruction::FolderState(".".into())
        );
        assert!(!pool.replaced_by_configuration(id, false, |_| false));
    }

    #[test]
    fn pool_label_matches_display_and_is_shared() {
        let pool = InstructionPool::new();
        let instruction = HashInstruction::ProjectConfiguration("proj".to_string());
        let id = pool.intern(instruction.clone());

        let key = pool.label(id);
        assert_eq!(&*key, instruction.to_string());
        // Every call hands out the same allocation, not a fresh string.
        assert!(Arc::ptr_eq(&key, &pool.label(id)));
    }

    #[test]
    fn overlapping_disk_groups_share_their_glob_strings() {
        let pool = InstructionPool::new();
        let group = |extra: &str| {
            let id = pool.intern(HashInstruction::ignored_files(vec![
                "shared/**".into(),
                extra.into(),
            ]));
            let HashInstruction::IgnoredFileSet { globs, .. } = pool.get(id).value().clone() else {
                unreachable!()
            };
            globs
        };
        let a = group("a/**");
        let b = group("b/**");
        assert!(Arc::ptr_eq(&a[0], &b[0]));
    }

    #[test]
    fn disk_backed_display_lists_globs_in_declared_order() {
        let instruction = HashInstruction::ignored_files(vec![
            "libs/ui/dist/**/*.js".into(),
            "!libs/ui/dist/**/*.map".into(),
        ]);
        assert_eq!(
            instruction.to_string(),
            "files:[libs/ui/dist/**/*.js,!libs/ui/dist/**/*.map]"
        );
    }

    #[test]
    fn the_two_backing_stores_never_share_a_pool_key() {
        let globs = vec!["libs/ui/**/*.ts".to_string()];
        assert_ne!(
            HashInstruction::ProjectFileSet("ui".into(), globs.clone()).to_string(),
            HashInstruction::ignored_files(globs.clone()).to_string()
        );
        assert_ne!(
            HashInstruction::WorkspaceFileSet(globs.clone()).to_string(),
            HashInstruction::ignored_files(globs).to_string()
        );
    }

    #[test]
    fn hash_instruction_stays_small() {
        // Plans hold one HashInstruction per (task x transitive-dep input) —
        // millions on large workspaces — and the enum sizes to its largest
        // variant. Box large payloads instead of growing this (NXC-4604).
        assert!(std::mem::size_of::<HashInstruction>() <= 56);
    }
}
