use std::collections::HashMap;
use std::sync::Arc;

#[cfg(not(target_arch = "wasm32"))]
use napi::bindgen_prelude::AsyncTask;
use napi::bindgen_prelude::External;
#[cfg(not(target_arch = "wasm32"))]
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
#[cfg(not(target_arch = "wasm32"))]
use napi::{Env, Task};

use crate::glob::plugin_globs::PluginGlobs;
use crate::types::FileData;
#[cfg(not(target_arch = "wasm32"))]
use crate::watch::types::WatchEvent;
use crate::workspace::outputs_tracking::TaskOutputs;
use crate::workspace::types::{NxWorkspaceFiles, UpdatedWorkspaceFiles};
use nx_core::project_graph::utils::ProjectRootMappings;
use nx_core::workspace::context;
use nx_core::workspace::types::ProjectFiles;

#[napi(object)]
#[derive(Default)]
pub struct WorkspaceContextOptions {
    /// Keep the files current from a watcher the context owns. Watching
    /// starts before the scan, so nothing written after construction is
    /// missed. Off by default; ignored on wasm, which has no watcher.
    pub watch: Option<bool>,
    /// Paths the watch reports even though a hardcoded ignore covers them,
    /// as the daemon does for its own process file. They reach the event
    /// stream only, never the files: the workspace ignore rules still decide
    /// what enters those.
    pub always_watch: Option<Vec<String>>,
}

impl From<WorkspaceContextOptions> for context::WorkspaceContextOptions {
    fn from(options: WorkspaceContextOptions) -> Self {
        Self {
            watch: options.watch,
            always_watch: options.always_watch,
        }
    }
}

/// What one application of changes did to the files. `seq` is the context's
/// change sequence afterwards; it is unchanged, and the lists empty, when
/// nothing the batch reported was really different. A path can reach a
/// consumer in more than one batch (see `settle`): the one with the higher
/// `seq` holds its later state.
#[napi(object)]
pub struct ChangeBatch {
    pub seq: i64,
    pub created_files: Vec<FileData>,
    pub updated_files: Vec<FileData>,
    pub deleted_files: Vec<String>,
}

impl From<context::ChangeBatch> for ChangeBatch {
    fn from(batch: context::ChangeBatch) -> Self {
        Self {
            seq: batch.seq,
            created_files: batch.created_files.into_iter().map(Into::into).collect(),
            updated_files: batch.updated_files.into_iter().map(Into::into).collect(),
            deleted_files: batch.deleted_files,
        }
    }
}

impl From<ChangeBatch> for context::ChangeBatch {
    fn from(batch: ChangeBatch) -> Self {
        Self {
            seq: batch.seq,
            created_files: batch.created_files.into_iter().map(Into::into).collect(),
            updated_files: batch.updated_files.into_iter().map(Into::into).collect(),
            deleted_files: batch.deleted_files,
        }
    }
}

/// Converted on the JS thread, where converting applies what the watch
/// delivered and takes everything applied since the last take.
#[cfg(not(target_arch = "wasm32"))]
pub struct PendingChanges(context::PendingChanges);

#[cfg(not(target_arch = "wasm32"))]
impl napi::bindgen_prelude::ToNapiValue for PendingChanges {
    unsafe fn to_napi_value(
        env: napi::sys::napi_env,
        pending: Self,
    ) -> napi::Result<napi::sys::napi_value> {
        // A panic must reach the subscriber as an error, not unwind into Node.
        let batch = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pending.0.take()))
            .map_err(|_| {
                napi::Error::new(
                    napi::Status::GenericFailure,
                    "failed to apply the changes the watch delivered",
                )
            })?;
        unsafe { ChangeBatch::to_napi_value(env, batch.into()) }
    }
}

/// Waits for the walk behind a context on a libuv thread, so JS can await the
/// files without holding its own thread while the walk runs.
#[cfg(not(target_arch = "wasm32"))]
pub struct FilesReady(context::FilesReady);

#[cfg(not(target_arch = "wasm32"))]
impl Task for FilesReady {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<()> {
        self.0.wait();
        Ok(())
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> napi::Result<()> {
        Ok(())
    }
}

#[napi]
pub struct WorkspaceContext {
    pub(crate) inner: context::WorkspaceContext,
}

// TODO(v25): drop options in third place, the pre-24.2 signature Nx
// Console still uses.
fn legacy_options(
    cache_directory: Option<napi::Either<String, WorkspaceContextOptions>>,
    options: Option<WorkspaceContextOptions>,
) -> (Option<String>, context::WorkspaceContextOptions) {
    let (cache_directory, options) = match cache_directory {
        Some(napi::Either::B(legacy)) => (None, legacy),
        Some(napi::Either::A(dir)) => (Some(dir), options.unwrap_or_default()),
        None => (None, options.unwrap_or_default()),
    };
    (cache_directory, options.into())
}

#[napi]
impl WorkspaceContext {
    /// No disk-backed walk enters the workspace data directory or the Nx
    /// cache directory, given as absolute paths.
    #[napi(constructor)]
    pub fn new(
        workspace_root: String,
        workspace_data_directory: String,
        cache_directory: Option<napi::Either<String, WorkspaceContextOptions>>,
        options: Option<WorkspaceContextOptions>,
    ) -> napi::Result<Self> {
        let (cache_directory, options) = legacy_options(cache_directory, options);
        Ok(Self {
            inner: context::WorkspaceContext::new(
                workspace_root,
                workspace_data_directory,
                cache_directory,
                Some(options),
            )?,
        })
    }

    /// Loads the files the last walk recorded instead of walking. For a
    /// process whose host already walked, such as a plugin worker.
    #[napi(factory)]
    pub fn from_archive(
        workspace_root: String,
        workspace_data_directory: String,
        cache_directory: Option<napi::Either<String, WorkspaceContextOptions>>,
        options: Option<WorkspaceContextOptions>,
    ) -> napi::Result<Self> {
        let (cache_directory, options) = legacy_options(cache_directory, options);
        Ok(Self {
            inner: context::WorkspaceContext::from_archive(
                workspace_root,
                workspace_data_directory,
                cache_directory,
                Some(options),
            )?,
        })
    }

    // A `&self` getter, not a pub field: napi field getters borrow exclusively,
    // which throws while `ready()` holds its borrow.
    #[napi(getter)]
    pub fn workspace_root(&self) -> String {
        self.inner.workspace_root()
    }

    /// Bumped once per applied batch that changed anything. Equal values
    /// mean equal files, so a consumer that remembers the value it computed
    /// from can skip recomputing.
    #[napi]
    pub fn change_seq(&self) -> i64 {
        self.inner.change_seq()
    }

    /// Walks the workspace again into this context, so it and the archive
    /// include writes made since the last walk. Does nothing while a walk is
    /// in progress. Await `ready()` before reading. What the walk finds
    /// changed goes to the subscriber.
    ///
    /// For a graph built without the daemon, where nothing watches: see
    /// `refreshWorkspaceContext`, called by
    /// `buildProjectGraphAndSourceMapsWithoutDaemon`.
    #[napi]
    pub fn refresh(&self) -> bool {
        self.inner.refresh()
    }

    /// Resolves once the files behind this context exist. The readers below
    /// block the calling thread until they do; awaiting this first keeps a
    /// plugin host responsive while its workers are connecting.
    #[cfg(not(target_arch = "wasm32"))]
    #[napi(ts_return_type = "Promise<void>")]
    pub fn ready(&self) -> AsyncTask<FilesReady> {
        AsyncTask::new(FilesReady(self.inner.files_ready()))
    }

    /// On wasm the files are gathered when the context is constructed.
    #[cfg(target_arch = "wasm32")]
    #[napi]
    pub fn ready(&self) {}

    #[napi]
    pub fn get_workspace_files(
        &self,
        project_root_map: HashMap<String, String>,
    ) -> anyhow::Result<NxWorkspaceFiles> {
        Ok(self.inner.get_workspace_files(project_root_map)?.into())
    }

    #[napi]
    pub fn glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> napi::Result<Vec<String>> {
        Ok(self.inner.glob(globs, exclude)?)
    }

    /// Performs multiple glob pattern matches against workspace files in parallel
    /// @returns An array of arrays, where each inner array contains the file paths
    /// that matched the corresponding glob pattern in the input. The outer array maintains the same order
    /// as the input globs.
    #[napi]
    pub fn multi_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> napi::Result<Vec<Vec<String>>> {
        Ok(self.inner.multi_glob(globs, exclude)?)
    }

    /// The files each plugin's `createNodes` pattern, `include` and `exclude`
    /// select, one list per plugin in input order.
    #[napi]
    pub fn glob_plugin_files(&self, plugins: Vec<PluginGlobs>) -> napi::Result<Vec<Vec<String>>> {
        let plugins: Vec<_> = plugins.into_iter().map(Into::into).collect();
        Ok(self.inner.glob_plugin_files(&plugins)?)
    }

    #[napi]
    pub fn hash_files_matching_globs(
        &self,
        glob_groups: Vec<Vec<String>>,
    ) -> napi::Result<Vec<String>> {
        Ok(self.inner.hash_files_matching_globs(glob_groups)?)
    }

    #[napi]
    pub fn hash_files_matching_glob(
        &self,
        globs: Vec<String>,
        exclude: Option<Vec<String>>,
    ) -> napi::Result<String> {
        Ok(self.inner.hash_files_matching_glob(globs, exclude)?)
    }

    /// Applies changes a caller learned of on its own. Waits through a walk in
    /// progress so the answer reflects them. Returns what really changed; the
    /// batch is not published to subscribers, only told to the observer.
    #[napi]
    pub fn incremental_update(
        &self,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    ) -> ChangeBatch {
        self.inner
            .incremental_update(updated_files, deleted_files)
            .into()
    }

    /// Applies a batch another process's watching context produced, for a
    /// context that does not watch. Nothing is read or hashed again.
    #[napi]
    pub fn apply_change_batch(&self, batch: ChangeBatch) -> ChangeBatch {
        self.inner.apply_change_batch(batch.into()).into()
    }

    #[napi]
    pub fn update_project_files(
        &self,
        #[napi(ts_arg_type = "Record<string, string>")] project_root_mappings: ProjectRootMappings,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>>")]
        project_files: &External<Arc<ProjectFiles>>,
        #[napi(ts_arg_type = "ExternalObject<Array<FileData>>")] global_files: &External<
            Arc<Vec<nx_core::types::FileData>>,
        >,
        updated_files: HashMap<String, String>,
        deleted_files: Vec<String>,
    ) -> UpdatedWorkspaceFiles {
        self.inner
            .update_project_files(
                project_root_mappings,
                project_files,
                global_files,
                updated_files,
                deleted_files,
            )
            .into()
    }

    #[napi]
    pub fn all_file_data(&self) -> Vec<FileData> {
        self.inner
            .all_file_data()
            .into_iter()
            .map(Into::into)
            .collect()
    }

    /// Recover from dropped watch events: re-walk, and report what changed
    /// against the files this context was holding. The fresh files are
    /// adopted, so the caller only has to feed the returned changes through
    /// its normal recomputation path. `onChanges` gets them with its next
    /// batch, unless `settle` or `takeAppliedChanges` takes them first.
    #[napi]
    pub fn rescan_and_diff(&self) -> ChangeBatch {
        self.inner.rescan_and_diff().into()
    }

    /// The subset of `paths` the file map holds: what the watch tracks, with
    /// the ignore rules applied. A path it does not hold is gitignored, gone,
    /// or not yet reported. Applies what the watch delivered first, as every
    /// other read of the files does, so a write already reported counts.
    #[napi]
    pub fn tracked_files(&self, paths: Vec<String>) -> Vec<String> {
        self.inner.tracked_files(paths)
    }

    /// Remembers each task's outputs, as given or else as they are on disk
    /// now, so `outputs_unchanged` can tell whether they still are.
    #[napi]
    pub fn record_outputs(&self, entries: Vec<TaskOutputs>) {
        self.inner
            .record_outputs(entries.into_iter().map(Into::into).collect())
    }

    /// Whether each task's outputs are still as last recorded for its hash.
    #[napi]
    pub fn outputs_unchanged(&self, entries: Vec<TaskOutputs>) -> Vec<bool> {
        self.inner
            .outputs_unchanged(entries.into_iter().map(Into::into).collect())
    }

    /// The files an `includeIgnored` fileset group matches on disk, sorted,
    /// skipping what this context's index skips. Given the workspace's
    /// project roots, an entry skips projects nested below the one it reads
    /// from, as hashing does.
    #[napi]
    pub fn expand_files_input(
        &self,
        globs: Vec<String>,
        project_roots: Option<Vec<String>>,
    ) -> anyhow::Result<Vec<String>> {
        self.inner.expand_files_input(globs, project_roots)
    }

    #[napi]
    pub fn get_files_in_directory(&self, directory: String) -> Vec<String> {
        self.inner.get_files_in_directory(directory)
    }
}

/// The watch-only half of the API, in its own block: napi registers every
/// method an impl block declares, so these cannot sit behind a per-method cfg.
#[cfg(not(target_arch = "wasm32"))]
#[napi]
impl WorkspaceContext {
    /// Subscribes to the context's changes: the callback is called whenever
    /// something was applied or delivered, with everything not yet taken by
    /// it or by `settle`. Replaces any earlier subscriber.
    #[napi]
    pub fn on_changes(
        &self,
        // napi calls the callback with one argument on failure, a JsError,
        // so a watch error arrives as (Error, undefined).
        #[napi(ts_arg_type = "(err: Error | null, batch: ChangeBatch | null) => void")]
        callback: ThreadsafeFunction<PendingChanges>,
    ) {
        self.inner.on_changes(Arc::new(move |result| match result {
            Ok(delivery) => {
                callback.call(
                    Ok(PendingChanges(delivery)),
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
            }
            Err(message) => {
                callback.call(
                    Err(napi::Error::new(napi::Status::GenericFailure, message)),
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
            }
        }));
    }

    /// Subscribes to every event the watch delivers, whether or not it
    /// concerns the files: writes under ignored directories included, and
    /// the `rescan` marker when the kernel dropped events. A re-walk reports
    /// the gitignored dotenv files it found changed here.
    /// Replaces any earlier subscriber. Batches applied to the files are
    /// `onChanges`.
    #[napi]
    pub fn on_watch_events(
        &self,
        // See `on_changes`: a failure arrives as (Error, undefined).
        #[napi(ts_arg_type = "(err: Error | null, events: WatchEvent[] | null) => void")]
        callback: ThreadsafeFunction<Vec<WatchEvent>>,
    ) {
        self.inner
            .on_watch_events(Arc::new(move |result| match result {
                Ok(events) => {
                    callback.call(
                        Ok(events.into_iter().map(WatchEvent::from).collect()),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
                Err(message) => {
                    callback.call(
                        Err(napi::Error::new(napi::Status::GenericFailure, message)),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
            }));
    }

    /// Applies everything the watch has delivered, waiting out the kernel hop,
    /// then takes every change applied and not yet taken, one entry per path
    /// at its latest state. The change subscriber takes from the same place,
    /// so no change is handed out twice.
    #[napi]
    pub fn settle(&self) -> ChangeBatch {
        self.inner.settle().into()
    }

    /// Takes every change applied and not yet taken, without waiting for the
    /// watch: for a caller that just applied changes itself, through
    /// `incrementalUpdate` or `rescanAndDiff`.
    #[napi]
    pub fn take_applied_changes(&self) -> ChangeBatch {
        self.inner.take_applied_changes().into()
    }

    /// Stops the watcher and forgets the subscribers. The files stay as they
    /// were; reads no longer pull anything in.
    #[napi]
    pub fn stop_watching(&self) {
        self.inner.stop_watching()
    }
}
