//! Reuses a plugin's last results while nothing they depended on has changed, as
//! `isolation/evaluation-cache.ts` describes. Everything here blocks, so it runs
//! off both the JS thread and the async ones.

mod checks;
mod env;

use futures::future::BoxFuture;
use napi::bindgen_prelude::BigInt;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::cell::{OnceCell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io;
use std::path::{MAIN_SEPARATOR, Path};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tracing::debug;
use xxhash_rust::xxh3::Xxh3Default;

pub use env::{EnvReads, HostEnv};

use super::messages::{CreateNodesResults, HookOutcome, PluginWorkerLoadResult};
use crate::native::db::plugin_cache::{
    NewPluginCacheEntry, PluginCache, PluginCacheBaseline, plugin_entry_stamp,
};
use crate::native::hasher::hash;
use crate::native::ipc::relayed::Relayed;
use crate::native::plugins::public_api::{
    CreateDependenciesContext, CreateMetadataContext, CreateNodesContext, RawProjectGraphDependency,
};
use crate::native::plugins::recording::{
    CallTrace, HashedFiles, RACY_NS, RecordingDirs, RecordingOptions, TouchedPaths, added_since_ns,
    from_stored, stamp, stored,
};
use crate::native::project_graph::ProjectGraph;
use crate::native::project_graph::file_map::{FileData, FileMap};
use crate::native::utils::path_kind::path_kind;
use crate::native::utils::path_stat::see;
use checks::{Lookup, Record};
use env::EnvScope;

/// What only the embedding process can answer.
pub trait CacheHost: Send + Sync {
    /// The workspace files that match `patterns` and git does not ignore.
    fn glob_files(&self, patterns: Vec<String>) -> BoxFuture<'static, anyhow::Result<Vec<String>>>;
    /// The JSON of the workspace's package manager and its version.
    fn package_manager(&self) -> BoxFuture<'static, Option<String>>;
    /// Values a traced worker would otherwise start processes to read.
    fn worker_env(&self) -> BoxFuture<'static, HashMap<String, String>>;
}

pub struct EvaluationCacheOptions {
    pub db: PluginCache,
    /// What decides which plugin code runs and on what.
    pub identity: Vec<String>,
    /// Names the plugin in logs.
    pub plugin: String,
    pub dirs: RecordingDirs,
    pub on_daemon: bool,
    pub process_uptime: Duration,
    pub host: Arc<dyn CacheHost>,
}

/// One plugin's stored results.
pub struct EvaluationCache {
    options: EvaluationCacheOptions,
    process_started: Instant,
    package_manager: OnceLock<Option<String>>,
}

/// Results that are stored apart from each other.
#[derive(Debug, Clone, Copy, PartialEq, Eq, strum::IntoStaticStr)]
#[strum(serialize_all = "camelCase")]
pub enum Slot {
    Load,
    CreateNodes,
    /// Holds an entry once nothing matched, since such a call stores no result.
    Unmatched,
    CreateDependencies,
    CreateMetadata,
}

/// A graph hook call.
#[derive(Clone)]
pub enum HookArgs {
    CreateNodes {
        config_files: Arc<Vec<String>>,
        context: Arc<CreateNodesContext>,
    },
    CreateDependencies {
        context: Arc<CreateDependenciesContext>,
        /// The createNodes entry whose state in the worker the hook may read.
        nodes_stamp: Option<String>,
    },
    CreateMetadata {
        graph: Arc<Relayed<ProjectGraph>>,
        context: Arc<CreateMetadataContext>,
    },
}

/// What a traced worker touched for a call.
#[derive(Clone)]
pub struct CallReads {
    pub trace: CallTrace,
    pub env: EnvReads,
    /// When the worker started loading, which what it touched then dates from.
    pub load_started: Option<i64>,
}

/// A result to store, taken before the caller gets it.
pub struct Answered {
    /// The JSON of `{ result }`.
    result: String,
    project_roots: Vec<String>,
    /// The createDependencies context fields the plugin read.
    context_fields: Option<Vec<String>>,
}

/// Dropped once a recording needs nothing more from the embedding process.
pub type HandOver = oneshot::Sender<()>;

pub struct Recording {
    pub reads: CallReads,
    pub started: i64,
    /// The plugin's own caches were off, so it read all it depends on.
    pub bypassed_plugin_caches: bool,
    pub handed_over: HandOver,
}

/// What decides an entry's key besides the hook's arguments.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    env: EnvReads,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_fields: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
struct Stored<T> {
    result: T,
}

#[derive(Serialize, Deserialize)]
struct StoredDependencies {
    dependencies: Relayed<Vec<RawProjectGraphDependency>>,
    #[serde(default, skip_serializing)]
    processed: Vec<(String, String)>,
}

/// The entry this checkout last stored, which its next one carries paths forward
/// from.
struct Baseline {
    id: String,
    header: Header,
    record: String,
    /// The plugin's own cache files, as the call that stored the entry left them.
    plugin_caches: Vec<(String, String)>,
}

struct NewEntry {
    result: String,
    extra: String,
    context_fields: Option<Vec<String>>,
    to_process: Option<HashedFiles>,
}

impl HookArgs {
    pub fn slot(&self) -> Slot {
        match self {
            Self::CreateNodes { .. } => Slot::CreateNodes,
            Self::CreateDependencies { .. } => Slot::CreateDependencies,
            Self::CreateMetadata { .. } => Slot::CreateMetadata,
        }
    }
}

impl Answered {
    /// `None` when `outcome` does not answer `args`.
    pub fn of(args: &HookArgs, outcome: &HookOutcome) -> Option<Self> {
        let mut project_roots = Vec::new();
        let result = match args {
            HookArgs::CreateNodes { .. } => {
                let results = outcome.result.as_ref()?;
                project_roots = project_roots_of(results);
                to_json(&Stored { result: results })
            }
            HookArgs::CreateDependencies { .. } => {
                let dependencies = outcome.dependencies.as_ref()?;
                format!(
                    r#"{{"result":{{"dependencies":{}}}}}"#,
                    to_json(dependencies)
                )
            }
            HookArgs::CreateMetadata { .. } => to_json(&Stored {
                result: outcome.metadata.as_ref()?,
            }),
        };
        Some(Self {
            result,
            project_roots,
            context_fields: outcome.context_reads.clone(),
        })
    }
}

impl EvaluationCache {
    pub fn new(options: EvaluationCacheOptions) -> Self {
        let now = Instant::now();
        Self {
            process_started: now.checked_sub(options.process_uptime).unwrap_or(now),
            package_manager: OnceLock::new(),
            options,
        }
    }

    /// The filesystem clock's current time, which file times are compared with.
    pub fn start_stamp(&self) -> Option<i64> {
        let dirs = &self.options.dirs;
        stamp(&dirs.stamp_dir, &dirs.busy_dirs)
    }

    pub async fn worker_env(&self) -> HashMap<String, String> {
        self.options.host.worker_env().await
    }

    /// What the plugin's worker last answered when it loaded, while nothing it read
    /// as it did has changed. Plugin caches are left out, as they do not shape that.
    pub fn lookup_load(&self, env: &HostEnv) -> Option<PluginWorkerLoadResult> {
        self.find(
            Slot::Load,
            &Lookup::begin(),
            |header| self.key(Slot::Load, &[], header, env),
            |_| true,
            |_, result, _| read_result(&result),
        )
    }

    pub fn store_load(&self, loaded: &PluginWorkerLoadResult, env: &HostEnv, recording: Recording) {
        let header = Header {
            env: env_of(&recording.reads),
            context_fields: None,
        };
        let result = to_json(&Stored { result: loaded });
        let entry = NewEntry::plain(result);
        self.record(Slot::Load, &[], header, entry, vec![], None, env, recording);
    }

    /// Notes a createNodes call that nothing matched, which needed no worker.
    pub fn store_unmatched(&self, env: &HostEnv, handed_over: HandOver) {
        let Some(started) = self
            .start_stamp()
            .filter(|_| !self.has_entry(Slot::CreateNodes))
        else {
            return;
        };
        let recording = Recording {
            reads: CallReads {
                trace: CallTrace::new(TouchedPaths::default(), None, None),
                env: EnvReads::default(),
                load_started: None,
            },
            started,
            bypassed_plugin_caches: false,
            handed_over,
        };
        let entry = NewEntry::plain(r#"{"result":null}"#.to_string());
        self.record(
            Slot::Unmatched,
            &[],
            Header::default(),
            entry,
            vec![],
            None,
            env,
            recording,
        );
    }

    /// Whether any checkout stored an entry this one could use.
    pub fn has_entry(&self, slot: Slot) -> bool {
        let stored = |slot| {
            let found = self
                .options
                .db
                .candidates(self.slot(slot), self.root().to_string());
            !self.or_log(found).unwrap_or_default().is_empty()
        };
        stored(slot) || (slot == Slot::CreateNodes && stored(Slot::Unmatched))
    }

    /// The result of an earlier call that still holds for this one, and the stamp of
    /// the entry it came from.
    pub fn lookup(&self, args: &HookArgs, env: &HostEnv) -> Option<(HookOutcome, String)> {
        let lookup = Lookup::begin();
        let slot = args.slot();
        let scope = Scope::of(args);
        let key = |header: &Header| {
            let fields = header.context_fields.as_deref().unwrap_or_default();
            self.key(slot, &scope.parts(fields), header, env)
        };
        match args {
            HookArgs::CreateNodes { config_files, .. } => {
                let files = sorted(config_files);
                let mut listings = HashMap::new();
                self.find(
                    slot,
                    &lookup,
                    key,
                    |record| {
                        let same = record.config_files.iter().eq(files.iter().copied());
                        if !same {
                            self.log(slot, "the matched config files changed");
                        }
                        same
                    },
                    |record, result, stamp| {
                        let listing =
                            self.listing_hash(&files, &record.project_roots, &mut listings);
                        if self.or_log(listing)? != record.listing_hash {
                            self.log(slot, "files were added or removed under a project root");
                            return None;
                        }
                        let result = Some(read_result::<CreateNodesResults>(&result)?);
                        let outcome = HookOutcome {
                            result,
                            ..Default::default()
                        };
                        Some((outcome, stamp))
                    },
                )
            }
            HookArgs::CreateDependencies { context, .. } => self.find(
                slot,
                &lookup,
                key,
                |_| true,
                |_, result, stamp| {
                    let stored: StoredDependencies = read_result(&result)?;
                    let hashes = hashes_by_file(&context.file_map);
                    let changed = stored
                        .processed
                        .iter()
                        .find(|(file, hash)| hashes.get(file.as_str()) != Some(&hash.as_str()));
                    if let Some((file, _)) = changed {
                        self.log(
                            slot,
                            format!("{file} changed or was removed since it was processed"),
                        );
                        return None;
                    }
                    let outcome = HookOutcome {
                        dependencies: Some(stored.dependencies),
                        ..Default::default()
                    };
                    Some((outcome, stamp))
                },
            ),
            HookArgs::CreateMetadata { .. } => self.find(
                slot,
                &lookup,
                key,
                |_| true,
                |_, result, stamp| {
                    let outcome = HookOutcome {
                        metadata: Some(read_result(&result)?),
                        ..Default::default()
                    };
                    Some((outcome, stamp))
                },
            ),
        }
    }

    /// Stores a call's result and answers the entry's stamp, or `None` when it cannot
    /// be stored.
    pub fn store(
        &self,
        args: &HookArgs,
        answered: Answered,
        env: &HostEnv,
        recording: Recording,
    ) -> Option<String> {
        let slot = args.slot();
        let bypassed = recording.bypassed_plugin_caches;
        // Without one, plugin caches may have skipped reads.
        let previous = if bypassed {
            None
        } else {
            Some(self.baseline(slot)?)
        };
        let reads = &recording.reads;
        if reads.trace.used_build_daemon() {
            self.log(
                slot,
                "not caching: a build daemon did its work, and its reads are not traced",
            );
            if bypassed {
                self.record_unstored(slot, true);
            }
            return None;
        }
        let touched = reads
            .trace
            .plugin_caches(self.options.dirs.data_dir.clone());
        if let Some(path) = previous
            .as_ref()
            .and_then(|previous| self.unrecorded_plugin_cache(previous, &touched))
        {
            self.log(
                slot,
                format!(
                    "not caching: the plugin used {path}, which a call this cache did not record may have filled"
                ),
            );
            return None;
        }
        // A cache file this call created holds only what the call worked out from
        // reads recorded here. One that was already there may not.
        let since = reads.load_started.unwrap_or(recording.started);
        if bypassed
            && let Some(path) = touched
                .reads
                .iter()
                .find(|path| !self.created_since(path, &touched.writes, since))
        {
            self.log(
                slot,
                format!("not caching: it read {path} with plugin caches off"),
            );
            self.record_unstored(slot, true);
            return None;
        }
        let entry = self.new_entry(args, answered, recording.started, previous.as_ref())?;
        let mut env_reads = previous
            .as_ref()
            .map(|previous| previous.header.env.clone())
            .unwrap_or_default();
        env_reads.merge(&env_of(reads));
        let header = Header {
            env: env_reads,
            context_fields: entry.context_fields.clone(),
        };
        // Taken now, as the call left them.
        let plugin_caches = self.plugin_cache_fingerprints(&touched, previous.as_ref());
        let scope = Scope::of(args).parts(entry.context_fields.as_deref().unwrap_or_default());
        let carried = previous.map(|previous| previous.record);
        self.record(
            slot,
            &scope,
            header,
            entry,
            plugin_caches,
            carried,
            env,
            recording,
        )
    }

    fn new_entry(
        &self,
        args: &HookArgs,
        answered: Answered,
        started: i64,
        previous: Option<&Baseline>,
    ) -> Option<NewEntry> {
        Some(match args {
            HookArgs::CreateNodes { config_files, .. } => {
                let files = sorted(config_files);
                let listing =
                    self.listing_hash(&files, &answered.project_roots, &mut HashMap::new());
                NewEntry {
                    extra: serde_json::json!({
                        "configFiles": files,
                        "projectRoots": answered.project_roots,
                        "listingHash": self.or_log(listing)?,
                    })
                    .to_string(),
                    ..NewEntry::plain(answered.result)
                }
            }
            HookArgs::CreateDependencies { context, .. } => {
                // Carried forward like the paths: a plugin cache may have skipped the
                // fields and the files it processed.
                let carried = match previous {
                    Some(previous) => {
                        let result = self.or_log(self.options.db.result(previous.id.clone()))??;
                        read_result::<StoredDependencies>(&result)?.processed
                    }
                    None => vec![],
                };
                // Untraced field reads leave nothing to narrow the key to.
                let read = answered
                    .context_fields
                    .unwrap_or_else(|| CONTEXT_FIELDS.map(String::from).to_vec());
                let mut fields: BTreeSet<String> = previous
                    .and_then(|previous| previous.header.context_fields.clone())
                    .unwrap_or_default()
                    .into_iter()
                    .chain(read)
                    .collect();
                // About one call, so not carried forward.
                fields.remove(SOME_FILES);
                let read_files =
                    fields.contains("filesToProcess") || fields.contains("filesToProcess.");
                let count = |map| all_files(map).count();
                if read_files && count(&context.files_to_process) != count(&context.file_map) {
                    fields.insert(SOME_FILES.to_string());
                }
                let hashes = hashes_by_file(&context.file_map);
                // A pair for a file missing from the file map fails every lookup while
                // the file stays missing, so it is dropped.
                let carried: Vec<_> = carried
                    .into_iter()
                    .filter(|(file, _)| hashes.contains_key(file.as_str()))
                    .collect();
                let files: Vec<&FileData> = if read_files {
                    all_files(&context.files_to_process).collect()
                } else {
                    vec![]
                };
                NewEntry {
                    to_process: Some(HashedFiles {
                        root: context.workspace_root.clone(),
                        files: files.iter().map(|data| data.file.clone()).collect(),
                        hashes: files.iter().map(|data| data.hash.clone()).collect(),
                        carried: to_json(&carried),
                        hashed_since_ns: BigInt::from(self.before_process_started(started)),
                    }),
                    context_fields: Some(fields.into_iter().collect()),
                    ..NewEntry::plain(answered.result)
                }
            }
            HookArgs::CreateMetadata { .. } => NewEntry::plain(answered.result),
        })
    }

    /// An instant before this process started, and so before Nx hashed any file, on
    /// the clock `started` was read from. The margin covers coarse file times.
    fn before_process_started(&self, started: i64) -> i64 {
        let uptime = i64::try_from(self.process_started.elapsed().as_nanos()).unwrap_or(i64::MAX);
        started.saturating_sub(uptime).saturating_sub(RACY_NS)
    }

    /// Whether the next call can carry the baseline's paths forward, or must run with
    /// plugin caches off and record them again.
    pub fn can_carry_forward(&self, slot: Slot) -> bool {
        let Some(baseline) = self.baseline(slot) else {
            return false;
        };
        let rewritten = baseline.plugin_caches.iter().find(|(path, before)| {
            cache_fingerprint(&from_stored(path, &self.options.dirs)).as_ref() != Some(before)
        });
        if let Some((path, _)) = rewritten {
            self.log(
                slot,
                format!("{path} was rewritten by a call this cache did not record"),
            );
        }
        rewritten.is_none()
    }

    /// Drops the baseline after a call that filled the plugin's caches without
    /// storing. Entries still hold, because they do not rest on those caches.
    pub fn forget(&self, slot: Slot) {
        self.or_log(
            self.options
                .db
                .forget_baseline(self.slot(slot), self.root().to_string()),
        );
    }

    /// Whether a recent call from a fresh worker could not be stored. Such a call
    /// costs the plugin its caches, so another one waits.
    pub fn is_unstorable(&self, slot: Slot) -> bool {
        self.or_log(
            self.options
                .db
                .holds_off(self.slot(slot), self.root().to_string()),
        )
        .unwrap_or(true)
    }

    /// Notes such a call. With `lasting`, no later call can be stored either.
    pub fn record_unstored(&self, slot: Slot, lasting: bool) {
        self.or_log(self.options.db.record_failure(
            self.slot(slot),
            self.root().to_string(),
            lasting,
        ));
    }

    pub fn log(&self, slot: Slot, message: impl AsRef<str>) {
        let hook: &str = slot.into();
        debug!(
            "[plugin-evaluation-cache] {} {hook}: {}",
            self.options.plugin,
            message.as_ref()
        );
    }

    /// What `accept` makes of the first entry whose key and paths still match, given
    /// its record, result and stamp. `fits` turns an entry down before its paths are
    /// checked.
    fn find<T>(
        &self,
        slot: Slot,
        lookup: &Lookup,
        key_of: impl Fn(&Header) -> String,
        fits: impl Fn(&Record) -> bool,
        mut accept: impl FnMut(&Record, String, String) -> Option<T>,
    ) -> Option<T> {
        let db = &self.options.db;
        let root = self.root();
        let candidates = self.or_log(db.candidates(self.slot(slot), root.to_string()))?;
        let mut tried = candidates.is_empty();
        for candidate in candidates {
            let Ok(header) = serde_json::from_str::<Header>(&candidate.header) else {
                continue;
            };
            if candidate.key != key_of(&header) {
                continue;
            }
            tried = true;
            let id = candidate.id;
            let Some(stored) = self.or_log(db.record(id.clone(), root.to_string()))? else {
                continue;
            };
            let Ok(record) = serde_json::from_str::<Record>(&stored.record) else {
                continue;
            };
            if !fits(&record) {
                continue;
            }
            let stats: Vec<String> = stored
                .stats
                .and_then(|stats| serde_json::from_str(&stats).ok())
                .unwrap_or_default();
            let now = match lookup.holds(&record, &stats, &self.options.dirs) {
                Ok(now) => now,
                Err(changed) => {
                    self.log(slot, changed);
                    continue;
                }
            };
            let Some(result) = self.or_log(db.result(id.clone()))? else {
                continue;
            };
            let stamp = plugin_entry_stamp(candidate.key, stored.record);
            if let Some(accepted) = accept(&record, result, stamp) {
                let restatted = (now != stats).then(|| to_json(&now));
                self.or_log(db.mark_used(id, root.to_string(), restatted));
                return Some(accepted);
            }
        }
        if !tried {
            self.log(
                slot,
                "its arguments, nx.json, the plugin's options or an environment variable it read changed",
            );
        }
        None
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &self,
        slot: Slot,
        scope: &[String],
        header: Header,
        entry: NewEntry,
        plugin_caches: Vec<(String, String)>,
        carried: Option<String>,
        env: &HostEnv,
        recording: Recording,
    ) -> Option<String> {
        let dirs = &self.options.dirs;
        let root = self.root().to_string();
        let first_attempt = recording.bypassed_plugin_caches;
        let entry_to_store = NewPluginCacheEntry {
            slot: self.slot(slot),
            key: self.key(slot, scope, &header, env),
            only_root: self.names_root(&entry.result).then(|| root.clone()),
            header: to_json(&header),
            extra: entry.extra,
            result: entry.result,
            workspace_root: root,
            plugin_caches: to_json(&plugin_caches),
            first_attempt,
        };
        let options = RecordingOptions {
            started_ns: BigInt::from(recording.started),
            load_started_ns: recording.reads.load_started.map(BigInt::from),
            carried,
            to_process: entry.to_process,
        };
        let storing = self.options.db.record_and_store(
            entry_to_store,
            &recording.reads.trace,
            options,
            dirs.clone(),
        );
        drop(recording.handed_over);
        let storing = match storing {
            Ok(storing) => storing,
            Err(e) => {
                self.log(slot, format!("could not record the call: {e}"));
                if first_attempt {
                    self.record_unstored(slot, false);
                }
                return None;
            }
        };
        let stored = self.or_log(Handle::current().block_on(storing))?;
        if let Some(refused) = stored.refused {
            self.log(slot, format!("not caching: {refused}"));
        }
        stored.stamp
    }

    fn root(&self) -> &str {
        &self.options.dirs.workspace_root
    }

    fn slot(&self, slot: Slot) -> String {
        let name: &str = slot.into();
        hash(to_json(&(name, &self.options.identity)).as_bytes())
    }

    fn key(&self, slot: Slot, scope: &[String], header: &Header, env: &HostEnv) -> String {
        let name: &str = slot.into();
        let env_scope = EnvScope {
            vars: &env.vars,
            workspace_root: self.root(),
            on_daemon: self.options.on_daemon,
        };
        let package_manager = header
            .env
            .needs_package_manager()
            .then(|| self.package_manager())
            .flatten();
        let parts = (
            name,
            &self.options.identity,
            scope,
            env_scope.nx(),
            env_scope.read(&header.env, package_manager),
        );
        hash(to_json(&parts).as_bytes())
    }

    fn package_manager(&self) -> Option<&str> {
        self.package_manager
            .get_or_init(|| Handle::current().block_on(self.options.host.package_manager()))
            .as_deref()
    }

    fn baseline(&self, slot: Slot) -> Option<Baseline> {
        let db = &self.options.db;
        let stored = self.or_log(db.baseline(self.slot(slot), self.root().to_string()))??;
        let PluginCacheBaseline {
            id,
            header,
            record,
            plugin_caches,
        } = stored;
        Some(Baseline {
            id,
            header: serde_json::from_str(&header).ok()?,
            record,
            plugin_caches: serde_json::from_str(&plugin_caches).ok()?,
        })
    }

    /// Which files git does not ignore are under the config files' directories and
    /// the project roots.
    fn listing_hash(
        &self,
        config_files: &[&String],
        project_roots: &[String],
        known: &mut HashMap<Vec<String>, String>,
    ) -> anyhow::Result<String> {
        let dirs = config_files
            .iter()
            .map(|file| file.rsplit_once('/').map_or(".", |(dir, _)| dir));
        let roots: BTreeSet<&str> = project_roots
            .iter()
            .map(String::as_str)
            .chain(dirs)
            .collect();
        let patterns: Vec<String> = roots
            .into_iter()
            .map(|root| match root {
                "" | "." => "**/*".to_string(),
                root => format!("{root}/**/*"),
            })
            .collect();
        if let Some(hash) = known.get(&patterns) {
            return Ok(hash.clone());
        }
        let mut files = if patterns.is_empty() {
            vec![]
        } else {
            Handle::current().block_on(self.options.host.glob_files(patterns.clone()))?
        };
        files.sort_unstable();
        let hash = hash(to_json(&files).as_bytes());
        known.insert(patterns, hash.clone());
        Ok(hash)
    }

    /// A plugin cache file the call read, or found by checking, that no recorded call
    /// left behind. Its contents may stand in for reads the entry never saw.
    fn unrecorded_plugin_cache<'a>(
        &self,
        previous: &Baseline,
        touched: &'a TouchedPaths,
    ) -> Option<&'a String> {
        let known: HashSet<String> = previous
            .plugin_caches
            .iter()
            .map(|(path, _)| from_stored(path, &self.options.dirs))
            .collect();
        let kind = |path: &str| path_kind(Path::new(path));
        let read = touched
            .reads
            .iter()
            .find(|path| !known.contains(*path) && !kind(path).starts_with('d'));
        read.or_else(|| {
            touched.probes.iter().find(|path| {
                !known.contains(*path)
                    && !touched.writes.contains(path)
                    && kind(path).starts_with('f')
            })
        })
    }

    /// Whether a call that started at `started` wrote `path` where nothing was.
    fn created_since(&self, path: &String, writes: &[String], started: i64) -> bool {
        let dirs = &self.options.dirs;
        let split = path.rsplit_once(MAIN_SEPARATOR);
        split.is_some_and(|(dir, name)| {
            dir == dirs.data_dir
                && writes.contains(path)
                && added_since_ns(&dirs.stamp_dir, &dirs.busy_dirs, dir, name, started)
        })
    }

    fn plugin_cache_fingerprints(
        &self,
        touched: &TouchedPaths,
        previous: Option<&Baseline>,
    ) -> Vec<(String, String)> {
        let dirs = &self.options.dirs;
        let before = previous.map_or(&[][..], |previous| &previous.plugin_caches);
        let paths: BTreeSet<String> = [&touched.reads, &touched.probes, &touched.writes]
            .into_iter()
            .flatten()
            .cloned()
            .chain(before.iter().map(|(path, _)| from_stored(path, dirs)))
            .collect();
        paths
            .iter()
            .filter_map(|path| Some((stored(path, dirs), cache_fingerprint(path)?)))
            .collect()
    }

    /// Whether a result spells out the workspace root, as an absolute path in a
    /// target's options does, so it may be wrong in a copy of the workspace.
    fn names_root(&self, json: &str) -> bool {
        let names = |root: &str| json.contains(to_json(&root).trim_matches('"'));
        let root = self.root();
        names(root) || (MAIN_SEPARATOR != '/' && names(&root.replace(MAIN_SEPARATOR, "/")))
    }

    /// Plugins run without a cache when its database fails.
    fn or_log<T>(&self, result: anyhow::Result<T>) -> Option<T> {
        result
            .inspect_err(|e| debug!("[plugin-evaluation-cache] {}: {e:#}", self.options.plugin))
            .ok()
    }
}

impl NewEntry {
    fn plain(result: String) -> Self {
        Self {
            result,
            extra: "{}".to_string(),
            context_fields: None,
            to_process: None,
        }
    }
}

const CONTEXT_FIELDS: [&str; 4] = ["externalNodes", "fileMap", "filesToProcess", "projects"];

/// Added to a call's reads when it was not asked to process every file.
const SOME_FILES: &str = "filesToProcess.some";

/// The part of a key that comes from a hook's arguments, each hashed once.
struct Scope<'a> {
    args: &'a HookArgs,
    context: String,
    graph: OnceCell<String>,
    /// By what `recordContextReads` in field-reads.ts calls each read.
    reads: RefCell<HashMap<String, Option<String>>>,
    projects: OnceCell<BTreeMap<&'a str, serde_json::Value>>,
}

impl<'a> Scope<'a> {
    fn of(args: &'a HookArgs) -> Self {
        let nx_json = match args {
            HookArgs::CreateNodes { context, .. } => &context.nx_json_configuration,
            HookArgs::CreateDependencies { context, .. } => &context.nx_json_configuration,
            HookArgs::CreateMetadata { context, .. } => &context.nx_json_configuration,
        };
        Self {
            context: hash_json(nx_json),
            args,
            graph: OnceCell::new(),
            reads: RefCell::default(),
            projects: OnceCell::new(),
        }
    }

    /// Only what the plugin read of the context counts, so an edit misses only the
    /// plugins that looked at what it changed.
    fn parts(&self, reads: &[String]) -> Vec<String> {
        let mut parts = vec![self.context.clone()];
        match self.args {
            HookArgs::CreateNodes { .. } => {}
            HookArgs::CreateMetadata { graph, .. } => {
                let hash = self.graph.get_or_init(|| hash_json(&**graph));
                parts.push(hash.clone());
            }
            HookArgs::CreateDependencies {
                context,
                nodes_stamp,
            } => {
                parts.push(nodes_stamp.clone().unwrap_or_default());
                for read in reads.iter().collect::<BTreeSet<_>>() {
                    let mut hashes = self.reads.borrow_mut();
                    let hash = hashes
                        .entry(read.clone())
                        .or_insert_with(|| self.hash_read(context, read));
                    if let Some(hash) = hash {
                        parts.push(read.clone());
                        parts.push(hash.clone());
                    }
                }
            }
        }
        parts
    }

    /// `None` for a read that is no part of the key.
    fn hash_read(&self, context: &'a CreateDependenciesContext, read: &str) -> Option<String> {
        if CONTEXT_FIELDS.contains(&read) {
            return Some(hash_field(context, read));
        }
        if let Some(field) = read.strip_prefix("projects.") {
            return Some(self.hash_project_field(context, field));
        }
        match read {
            // What was processed covers any of the same files, so which are to be
            // processed now is no part of the key.
            "fileMap." | "filesToProcess." => Some(hash_file_names(&context.file_map)),
            SOME_FILES => Some(hash_file_names(&context.files_to_process)),
            _ => None,
        }
    }

    /// Hashes one field of every project, or which fields each has when it is empty.
    fn hash_project_field(&self, context: &'a CreateDependenciesContext, field: &str) -> String {
        let projects = self.projects.get_or_init(|| {
            let json = |project| serde_json::to_value(project).expect("the project serializes");
            context
                .projects
                .iter()
                .map(|(name, project)| (name.as_str(), json(project)))
                .collect()
        });
        if field.is_empty() {
            let fields_of = |project: &serde_json::Value| -> BTreeSet<String> {
                project
                    .as_object()
                    .map(|fields| fields.keys().cloned().collect())
                    .unwrap_or_default()
            };
            return hash_json(
                &projects
                    .iter()
                    .map(|(name, project)| (name, fields_of(project)))
                    .collect::<Vec<_>>(),
            );
        }
        hash_json(
            &projects
                .iter()
                .map(|(name, project)| (name, project.get(field)))
                .collect::<Vec<_>>(),
        )
    }
}

/// The project of every file, without what is in the files.
fn hash_file_names(map: &FileMap) -> String {
    let names = |files: &'_ [FileData]| {
        let mut names: Vec<String> = files.iter().map(|data| data.file.clone()).collect();
        names.sort_unstable();
        names
    };
    let projects: BTreeMap<_, _> = map
        .project_file_map
        .iter()
        .map(|(project, files)| (project, names(files)))
        .collect();
    hash_json(&(names(&map.non_project_files), projects))
}

fn hash_field(context: &CreateDependenciesContext, field: &str) -> String {
    match field {
        "externalNodes" => hash_json(
            &context
                .external_nodes
                .iter()
                .flatten()
                .collect::<BTreeMap<_, _>>(),
        ),
        "projects" => hash_json(&context.projects.iter().collect::<BTreeMap<_, _>>()),
        "fileMap" => {
            let map = &context.file_map;
            hash_json(&(
                &map.non_project_files,
                map.project_file_map.iter().collect::<BTreeMap<_, _>>(),
            ))
        }
        // Not the dependencies found in each file, which are no input to finding them.
        _ => {
            let by_file = |files: &'_ [FileData]| {
                let mut files: Vec<_> = files
                    .iter()
                    .map(|data| (data.file.clone(), data.hash.clone()))
                    .collect();
                files.sort_unstable();
                files
            };
            let map = &context.files_to_process;
            let projects: BTreeMap<_, _> = map
                .project_file_map
                .iter()
                .map(|(project, files)| (project, by_file(files)))
                .collect();
            hash_json(&(by_file(&map.non_project_files), projects))
        }
    }
}

fn hash_json(value: &impl Serialize) -> String {
    struct Digest(Xxh3Default);
    impl io::Write for Digest {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.update(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut digest = Digest(Xxh3Default::new());
    serde_json::to_writer(io::BufWriter::new(&mut digest), value).expect("the value serializes");
    digest.0.digest().to_string()
}

fn all_files(map: &FileMap) -> impl Iterator<Item = &FileData> {
    map.non_project_files
        .iter()
        .chain(map.project_file_map.values().flatten())
}

fn hashes_by_file(map: &FileMap) -> HashMap<&str, &str> {
    all_files(map)
        .map(|data| (data.file.as_str(), data.hash.as_str()))
        .collect()
}

fn sorted(files: &[String]) -> Vec<&String> {
    let mut files: Vec<&String> = files.iter().collect();
    files.sort_unstable();
    files
}

/// The roots of the projects a createNodes result produced, sorted.
fn project_roots_of(results: &CreateNodesResults) -> Vec<String> {
    let roots: BTreeSet<&String> = results
        .iter()
        .filter_map(|(_, _, result)| result.raw().get("projects")?.as_object())
        .flat_map(|projects| projects.keys())
        .collect();
    roots.into_iter().cloned().collect()
}

/// What a call read, counting a child it started as reading everything.
fn env_of(reads: &CallReads) -> EnvReads {
    let mut env = reads.env.clone();
    env.all |= reads.trace.spawned();
    env
}

/// A plugin cache file's fingerprint, or `None` for a directory, which every write to
/// it touches.
fn cache_fingerprint(path: &str) -> Option<String> {
    match see(Path::new(path), true) {
        Some(seen) if seen.is_dir => None,
        Some(seen) => Some(seen.describe()),
        None => Some("-".to_string()),
    }
}

fn read_result<T: DeserializeOwned>(json: &str) -> Option<T> {
    serde_json::from_str::<Stored<T>>(json)
        .inspect_err(|e| debug!("[plugin-evaluation-cache] could not read a result: {e}"))
        .ok()
        .map(|stored| stored.result)
}

fn to_json(value: &(impl Serialize + ?Sized)) -> String {
    serde_json::to_string(value).expect("the value serializes")
}
