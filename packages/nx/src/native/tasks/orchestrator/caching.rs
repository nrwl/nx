//! Cache lookups, restores and writes, local and remote

use super::*;
use futures::TryFutureExt;
use serde::Deserialize;
use serde_json::{Value, json};

/// The local cache: `NxCache`, shared with JS. Its calls block, so they run
/// off this thread.
pub trait LocalCache: Send + Sync {
    fn cache_directory(&self) -> String;
    /// `temporaryOutputPath`: where a task's terminal output is kept
    fn task_outputs_path(&self, hash: &str) -> String;
    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>>;
    /// Indexes an entry the remote cache extracted and restores its outputs; `None`
    /// if an output links outside
    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>>;
    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>>;
    fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs>;
    /// Keeps `hashes` out of size eviction while their uploads read them
    fn pin(&self, _hashes: Vec<String>) -> anyhow::Result<()> {
        Ok(())
    }
    fn unpin(&self, _hashes: Vec<String>) -> anyhow::Result<()> {
        Ok(())
    }
    /// Prunes old cache records and batch logs as a run ends
    fn finish_run(&self) -> anyhow::Result<()>;
    /// `checkCacheFsInSync`: whether every entry in the cache directory is indexed
    fn files_in_sync(&self) -> anyhow::Result<bool>;
    /// `batchOutputPathForKey`: where a batch's worker log is captured
    fn batch_output_path(&self, key: &str) -> String {
        let dir = crate::native::cache::cache::batch_outputs_path(std::path::Path::new(
            &self.cache_directory(),
        ));
        dir.join(format!("{key}.log"))
            .to_string_lossy()
            .into_owned()
    }
    /// Rows for terminal output files written without a cache entry, by size
    fn record_terminal_outputs(&self, records: Vec<(String, u64)>) -> anyhow::Result<()>;
    fn write_terminal_output(&self, hash: &str, output: &str) -> std::io::Result<()> {
        std::fs::write(self.task_outputs_path(hash), output)
    }
    fn append_terminal_output(&self, hash: &str, text: &str) -> std::io::Result<()> {
        use std::io::Write;
        std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(self.task_outputs_path(hash))?
            .write_all(text.as_bytes())
    }
    fn terminal_output_size(&self, hash: &str) -> std::io::Result<u64> {
        Ok(std::fs::metadata(self.task_outputs_path(hash))?.len())
    }
}

impl LocalCache for NxCache {
    fn cache_directory(&self) -> String {
        self.cache_directory.clone()
    }

    fn task_outputs_path(&self, hash: &str) -> String {
        self.get_task_outputs_path(hash.to_string())
    }

    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        NxCache::get_batch(self, hashes)
    }

    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>> {
        self.apply_remote_cache_results(hash, result, Some(outputs))
    }

    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
        self.copy_files_from_cache_batch(entries)
    }

    fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        NxCache::put(self, hash, terminal_output, outputs, code)
    }

    fn record_terminal_outputs(&self, records: Vec<(String, u64)>) -> anyhow::Result<()> {
        NxCache::record_terminal_outputs(
            self,
            records
                .into_iter()
                .map(|(hash, size)| TerminalOutputRecord {
                    hash,
                    size: size as i64,
                })
                .collect(),
        )
    }

    fn files_in_sync(&self) -> anyhow::Result<bool> {
        self.check_cache_fs_in_sync()
    }

    fn pin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        NxCache::pin(self, hashes, pin_holder())
    }

    fn unpin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        NxCache::unpin(self, hashes, pin_holder())
    }

    fn finish_run(&self) -> anyhow::Result<()> {
        self.remove_old_cache_records()?;
        // Batch workers write these logs whichever cache is active
        crate::native::cache::cache::sweep_batch_outputs(self.cache_directory.clone().into())
    }
}

/// `PIN_HOLDER` in tasks-runner/cache.ts: this process's pins
fn pin_holder() -> String {
    format!("nx:{}", std::process::id())
}

/// A remote cache: the self-hosted HTTP one, or one only JS can load
pub trait RemoteCache {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, ::napi::Result<Option<CachedResult>>>;
    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, ::napi::Result<bool>>;
}

pub type RemoteCacheSource = Box<dyn Fn() -> Rc<dyn RemoteCache>>;

/// The daemon's record of whose outputs are on disk
pub trait OutputsDaemon {
    /// Whether each entry's outputs are still its hash's
    fn outputs_match(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<Vec<bool>>>;
    fn record_outputs(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<()>>;
}

impl OutputsDaemon for DaemonClient {
    fn outputs_match(
        &self,
        data: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<Vec<bool>>> {
        let client = self.clone();
        on_daemon_runtime(async move {
            let request = DaemonRequest::OutputsHashesMatchBatch { data };
            client.request(request, None).await
        })
    }

    fn record_outputs(
        &self,
        data: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<()>> {
        let client = self.clone();
        on_daemon_runtime(async move {
            let request = DaemonRequest::RecordOutputsHashBatch { data };
            client.request_raw(request, None).await.map(drop)
        })
    }
}

/// On napi's runtime: the client's connection outlives this run's
fn on_daemon_runtime<T: Send + 'static>(
    request: impl std::future::Future<Output = Result<T, DaemonClientError>> + Send + 'static,
) -> LocalBoxFuture<'static, anyhow::Result<T>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    ::napi::bindgen_prelude::spawn(async move {
        let _ = tx.send(request.await);
    });
    async move {
        let sent = rx.await;
        Ok(sent.map_err(|_| anyhow!("The daemon request was dropped"))??)
    }
    .boxed_local()
}

/// On napi's multi-thread runtime, as packing and unpacking block
impl RemoteCache for Arc<HttpRemoteCache> {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, ::napi::Result<Option<CachedResult>>> {
        let http = Arc::clone(self);
        on_napi_runtime(async move {
            HttpRemoteCache::retrieve(&http, hash, cache_directory.into()).await
        })
    }

    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, ::napi::Result<bool>> {
        let http = Arc::clone(self);
        on_napi_runtime(async move {
            HttpRemoteCache::store(&http, hash, cache_directory.into(), terminal_output, code).await
        })
    }
}

pub(super) fn on_napi_runtime<T: Send + 'static>(
    work: impl std::future::Future<Output = ::napi::Result<T>> + Send + 'static,
) -> LocalBoxFuture<'static, ::napi::Result<T>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    ::napi::bindgen_prelude::spawn(async move {
        let _ = tx.send(work.await);
    });
    async move {
        rx.await.unwrap_or_else(|_| {
            Err(::napi::Error::from_reason(
                "The remote cache call was dropped",
            ))
        })
    }
    .boxed_local()
}

/// Where local misses are fetched from and new entries uploaded to
pub(super) type Remote = Rc<dyn RemoteCache>;

/// What this run learned of the cache
#[derive(Default)]
pub(super) struct CacheState {
    /// From `init`: the remote cache, if any
    remote: RefCell<Option<Remote>>,
    /// Hashes confirmed absent from the cache this run; see `cacheMissedHashes`
    missed: RefCell<HashSet<String>>,
    /// Files the cache wrote for each task, until the daemon records them
    output_files: RefCell<HashMap<TaskIdx, Vec<OutputFile>>>,
    /// Tasks whose terminal output file this run wrote
    persisted: RefCell<HashSet<TaskIdx>>,
    /// Hits whose outputs could not be restored: their cached log and the
    /// daemon's record stay as they were
    unrestored: RefCell<HashSet<TaskIdx>>,
    /// Tasks a cache round has looked up, hit or not
    looked_up: RefCell<HashSet<TaskIdx>>,
    /// The cache round in flight
    round: RefCell<Option<SharedUnit>>,
    round_error: RefCell<Option<anyhow::Error>>,
}

impl CacheState {
    pub(super) fn set_remote(&self, remote: Option<Remote>) {
        *self.remote.borrow_mut() = remote;
    }

    pub(super) fn remote(&self) -> Option<Remote> {
        self.remote.borrow().clone()
    }

    pub(super) fn missed(&self, hash: &str) -> bool {
        self.missed.borrow().contains(hash)
    }

    pub(super) fn add_missed(&self, hash: String) {
        self.missed.borrow_mut().insert(hash);
    }

    pub(super) fn add_output_files(&self, task: TaskIdx, files: Vec<OutputFile>) {
        self.output_files.borrow_mut().insert(task, files);
    }

    pub(super) fn take_output_files(&self, task: TaskIdx) -> Option<Vec<OutputFile>> {
        self.output_files.borrow_mut().remove(&task)
    }

    /// Whether this is the first time `task`'s output was written
    pub(super) fn persist(&self, task: TaskIdx) -> bool {
        self.persisted.borrow_mut().insert(task)
    }

    pub(super) fn unrestored(&self, task: TaskIdx) -> bool {
        self.unrestored.borrow().contains(&task)
    }

    pub(super) fn looked_up(&self, task: TaskIdx) -> bool {
        self.looked_up.borrow().contains(&task)
    }

    pub(super) fn round(&self) -> Option<SharedUnit> {
        self.round.borrow().clone()
    }

    fn end_round(&self, tasks: &[TaskIdx], error: Option<anyhow::Error>) {
        self.looked_up.borrow_mut().extend(tasks);
        self.round.borrow_mut().take();
        if let Some(e) = error {
            self.round_error.borrow_mut().get_or_insert(e);
        }
    }

    pub(super) fn take_round_error(&self) -> Option<anyhow::Error> {
        self.round_error.borrow_mut().take()
    }

    pub(super) fn forget_persisted(&self, task: TaskIdx) {
        self.persisted.borrow_mut().remove(&task);
    }
}

/// Nx Cloud and the npm-package caches, which JS loads. JS answers a failure
/// it degrades with `error`, and throws one `handleRemoteCacheError` rethrows
pub(super) struct JsRemoteCache(pub(super) Rc<dyn Host>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsRemoteReply {
    #[serde(default)]
    hit: Option<JsCachedResult>,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsCachedResult {
    code: i16,
    terminal_output: Option<String>,
    outputs_path: String,
    size: Option<i64>,
}

impl JsRemoteCache {
    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'static, ::napi::Result<Option<JsCachedResult>>> {
        let host = Rc::clone(&self.0);
        async move {
            let reply = host
                .call(kind, payload)
                .await
                // `remote_cache_failed` passes InvalidArg on as fatal
                .map_err(|e| ::napi::Error::new(::napi::Status::InvalidArg, format!("{e:#}")))?;
            let reply: JsRemoteReply = serde_json::from_value(reply)
                .map_err(|e| ::napi::Error::new(::napi::Status::InvalidArg, e.to_string()))?;
            match reply.error {
                Some(message) => Err(::napi::Error::from_reason(message)),
                None => Ok(reply.hit),
            }
        }
        .boxed_local()
    }
}

impl RemoteCache for JsRemoteCache {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, ::napi::Result<Option<CachedResult>>> {
        let payload = json!({ "hash": hash, "cacheDirectory": cache_directory });
        self.call("remoteCacheRetrieve", payload)
            .map_ok(|hit| {
                hit.map(|hit| CachedResult {
                    code: hit.code,
                    terminal_output: hit.terminal_output,
                    outputs_path: hit.outputs_path,
                    size: hit.size,
                })
            })
            .boxed_local()
    }

    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, ::napi::Result<bool>> {
        let payload = json!({
            "hash": hash,
            "cacheDirectory": cache_directory,
            "terminalOutput": terminal_output,
            "code": code,
        });
        self.call("remoteCacheStore", payload)
            .map_ok(|_| true)
            .boxed_local()
    }
}

pub(in crate::native::tasks::orchestrator) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    tokio::task::spawn_blocking(work).await?
}

/// `tryAndRetry` on a blocking thread
pub(super) async fn with_retries<T: Send + 'static>(
    work: impl Fn() -> anyhow::Result<T> + Send + Sync + 'static,
) -> anyhow::Result<T> {
    let work = Arc::new(work);
    retrying(|| {
        let attempt = Arc::clone(&work);
        blocking(move || attempt())
    })
    .await
}

/// `tryAndRetry`'s step: its six attempts back off over up to ~20 s
#[cfg(not(test))]
const RETRY_STEP_SECS: f64 = 0.015;
/// So a test of what fails every attempt does not wait out the backoff
#[cfg(test)]
const RETRY_STEP_SECS: f64 = 0.000_1;

/// `tryAndRetry`: six attempts, backing off
pub(super) async fn retrying<
    T,
    E: std::fmt::Debug,
    F: std::future::Future<Output = Result<T, E>>,
>(
    mut attempt: impl FnMut() -> F,
) -> Result<T, E> {
    let base: f64 = rand::random_range(2.0..4.0);
    let mut attempts = 0;
    loop {
        attempts += 1;
        match attempt().await {
            Err(e) if attempts < 6 => {
                tracing::debug!("Retrying a cache operation: {e:?}");
                tokio::time::sleep(std::time::Duration::from_secs_f64(
                    RETRY_STEP_SECS * base.powi(attempts),
                ))
                .await;
            }
            done => return done,
        }
    }
}

/// Restores all in one call, or, if that fails, each on its own with
/// `copyFilesFromCache`'s retries
pub(super) async fn restore_outputs(
    cache: &Arc<dyn LocalCache>,
    entries: Vec<CacheRestore>,
) -> Vec<anyhow::Result<Option<Vec<OutputFile>>>> {
    let copy = |e: &CacheRestore| CacheRestore {
        cached_result: e.cached_result.clone(),
        outputs: e.outputs.clone(),
    };
    let batch: Vec<CacheRestore> = entries.iter().map(copy).collect();
    let all = Arc::clone(cache);
    if let Ok(files) = blocking(move || all.restore(batch)).await {
        return files.into_iter().map(Ok).collect();
    }
    join_all(entries.into_iter().map(|entry| {
        let cache = Arc::clone(cache);
        with_retries(move || Ok(cache.restore(vec![copy(&entry)])?.pop().flatten()))
    }))
    .await
}

/// Tasks whose results could not be stored, with why
pub(super) type Failed = Vec<(String, anyhow::Error)>;

/// A cache hit, before its outputs are restored
pub(in crate::native::tasks::orchestrator) struct CacheHit {
    code: i32,
    terminal_output: String,
    /// The entry to restore outputs from; remote hits come restored
    local: Option<CachedResult>,
}

impl Orchestrator {
    pub(super) fn should_cache_task_result(&self, idx: TaskIdx, code: i32) -> bool {
        self.graph[idx].cache && (self.config.cache_failures || code == 0)
    }

    pub(in crate::native::tasks::orchestrator) async fn fetch_cache_hits(
        &self,
        tasks: &[TaskIdx],
    ) -> anyhow::Result<Vec<(TaskIdx, CacheHit)>> {
        let to_query: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| {
                self.processor
                    .hashes
                    .hash_is(t, |h| !self.cache_state.missed(h))
            })
            .collect();
        if to_query.is_empty() {
            return Ok(vec![]);
        }
        let hashes: Vec<String> = to_query
            .iter()
            .map(|&t| self.hash(t).expect("queried tasks have hashes"))
            .collect();
        let cache = Arc::clone(&self.cache);
        let count = hashes.len();
        // A cache that cannot be read misses
        let entries = blocking(move || cache.get_batch(hashes))
            .await
            .unwrap_or_else(|e| {
                tracing::warn!("Could not read the cache\n\n{e:#}");
                vec![None; count]
            });
        let mut found: HashMap<TaskIdx, CacheHit> = HashMap::new();
        let mut misses = vec![];
        for (&t, entry) in to_query.iter().zip(entries) {
            match entry {
                Some(mut entry) => {
                    let hit = CacheHit {
                        code: entry.code.into(),
                        terminal_output: entry.terminal_output.take().unwrap_or_default(),
                        local: Some(entry),
                    };
                    found.insert(t, hit);
                }
                None => misses.push(t),
            }
        }
        let remote = self.cache_state.remote();
        match remote {
            _ if misses.is_empty() => {}
            Some(remote) => found.extend(self.remote_cache_hits(&*remote, &misses).await?),
            None => {}
        }
        let mut hits = vec![];
        for t in to_query {
            match found.remove(&t) {
                // Replay a cached result only under the condition it was cached under
                Some(hit) if self.should_cache_task_result(t, hit.code) => hits.push((t, hit)),
                _ => {
                    let hash = self.hash(t).expect("queried tasks have hashes");
                    self.cache_state.add_missed(hash);
                }
            }
        }
        Ok(hits)
    }

    /// Restores the hits' outputs. `start`: the group to fire `scheduleTask`
    /// (for `schedule`) and `startTasks` in first
    pub(in crate::native::tasks::orchestrator) async fn finalize_cache_hits(
        &self,
        mut hits: Vec<(TaskIdx, CacheHit)>,
        start: Option<(usize, &[TaskIdx])>,
    ) -> anyhow::Result<Vec<TaskResult>> {
        db_cache_enabled(self.config.color_supported, self.config.tui.is_some());
        let checks: Vec<usize> = (0..hits.len())
            .filter(|&i| hits[i].1.local.is_some() && !self.graph[hits[i].0].outputs.is_empty())
            .collect();
        if let Some((group_id, schedule)) = start {
            let hit_idxs: Vec<TaskIdx> = hits.iter().map(|(t, _)| *t).collect();
            self.schedule_tasks(schedule).await?;
            self.pre_run_steps(&hit_idxs, group_id).await?;
        }
        let matches = match &self.daemon {
            Some(daemon) if !checks.is_empty() => {
                let entries = {
                    checks
                        .iter()
                        .map(|&i| TaskOutputs {
                            outputs: self.graph[hits[i].0].outputs.clone(),
                            hash: self
                                .processor
                                .hashes
                                .get(hits[i].0)
                                .expect("a hit has a hash"),
                            files: None,
                        })
                        .collect()
                };
                // Copied when the daemon cannot say
                daemon.outputs_match(entries).await.ok()
            }
            _ => None,
        };
        // Copied unless the daemon says they are on disk already
        let copies: Vec<usize> = checks
            .iter()
            .enumerate()
            .filter(|(j, _)| !matches.as_ref().is_some_and(|m| m.get(*j) == Some(&true)))
            .map(|(_, &i)| i)
            .collect();
        if !copies.is_empty() {
            let entries: Vec<CacheRestore> = copies
                .iter()
                .map(|&i| CacheRestore {
                    cached_result: hits[i].1.local.take().expect("checked hits are local"),
                    outputs: self.graph[hits[i].0].outputs.clone(),
                })
                .collect();
            let restored = restore_outputs(&self.cache, entries).await;
            for (&i, restored) in copies.iter().zip(restored) {
                match restored {
                    Ok(Some(files)) if self.daemon.is_some() => {
                        self.cache_state.add_output_files(hits[i].0, files);
                    }
                    Ok(_) => {}
                    // Started already, so it fails rather than runs
                    Err(e) => {
                        self.cache_state.unrestored.borrow_mut().insert(hits[i].0);
                        hits[i].1.code = 1;
                        hits[i].1.terminal_output =
                            format!("Could not restore its outputs from the cache\n\n{e:#}");
                    }
                }
            }
        }
        let copied: HashSet<usize> = copies.into_iter().collect();
        Ok(hits
            .into_iter()
            .enumerate()
            .map(|(i, (t, hit))| TaskResult {
                task_id: self.id(t),
                // A replayed failure reports as a failure, so it counts as a failed run
                status: if hit.code != 0 {
                    TaskStatus::Failure
                } else if copied.contains(&i) {
                    TaskStatus::LocalCache
                } else if hit.local.is_none() {
                    TaskStatus::RemoteCache
                } else {
                    TaskStatus::LocalCacheKeptExisting
                },
                code: hit.code,
                terminal_output: Some(hit.terminal_output),
            })
            .collect())
    }

    /// Peeks at the scheduled tasks and resolves the cacheable ones that hit
    /// Looks up the scheduled tasks' cache hits in a round beside the
    /// coordinator, which dispatches the rest meanwhile. One round at a time
    pub(super) fn start_cache_round(self: &Rc<Self>) {
        if self.cache_state.round().is_some() {
            return;
        }
        let candidates: Vec<TaskIdx> = {
            let schedule = self.schedule.borrow();
            schedule
                .scheduled_tasks()
                .iter()
                .copied()
                .filter(|&t| {
                    let task = &self.graph[t];
                    self.processor
                        .hashes
                        .hash_is(t, |h| !self.cache_state.missed(h))
                        && !task.is_continuous()
                        && task.cache
                        && !self.cache_state.looked_up(t)
                })
                .collect()
        };
        if candidates.is_empty() {
            return;
        }
        let this = Rc::clone(self);
        let round = self.background.shared(async move {
            let group_id = this.groups.close();
            let results = this.resolve_cached_tasks(true, &candidates, group_id).await;
            this.groups.open(group_id);
            this.cache_state.end_round(&candidates, results.err());
            this.release_threads();
        });
        *self.cache_state.round.borrow_mut() = Some(round);
    }

    /// Whether `task` may be processed and dispatched: a cache round has
    /// looked it up, or it has nothing to look up
    pub(super) fn is_cache_resolved(&self, task: TaskIdx, do_not_skip_cache: bool) -> bool {
        let t = &self.graph[task];
        !do_not_skip_cache
            || t.is_continuous()
            || !t.cache
            || self.cache_state.looked_up(task)
            || (self.processor.hashes).hash_is(task, |h| self.cache_state.missed(h))
    }

    /// Whether the next task dispatched is the run's last unless the round in
    /// flight misses, and so must wait for it to know whether it gets a pty
    pub(super) fn round_decides_last_task(&self, do_not_skip_cache: bool) -> bool {
        if self.config.tui_enabled || self.cache_state.round().is_none() {
            return false;
        }
        let schedule = self.schedule.borrow();
        let resolved = (schedule.scheduled_tasks().iter())
            .filter(|&&t| self.is_cache_resolved(t, do_not_skip_cache))
            .count();
        schedule.has_only_scheduled_tasks() && resolved == 1 && !self.continuous.any_running()
    }

    /// Waits out the cache round in flight, if any
    pub(super) async fn settle_cache_round(&self) {
        let round = self.cache_state.round();
        if let Some(round) = round {
            round.await;
        }
    }

    /// Resolves the tasks that hit the cache and returns their results; the
    /// misses are left for the caller to run
    pub async fn resolve_cached_tasks(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        tasks: &[TaskIdx],
        group_id: usize,
    ) -> anyhow::Result<Vec<TaskResult>> {
        if !do_not_skip_cache || tasks.is_empty() {
            return Ok(vec![]);
        }
        let cacheable: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| self.graph[t].cache)
            .collect();
        if cacheable.is_empty() {
            return Ok(vec![]);
        }
        // One that failed to process fails in its own worker
        let processed = join_all(cacheable.iter().map(|&t| self.processor.processed(t))).await;
        let cacheable: Vec<TaskIdx> = cacheable
            .into_iter()
            .zip(processed)
            .filter_map(|(t, processed)| processed.is_ok().then_some(t))
            .collect();

        let hits = self.fetch_cache_hits(&cacheable).await?;
        // Misses dispatch while the hits restore
        self.release_threads();
        if hits.is_empty() {
            return Ok(vec![]);
        }

        // scheduleTask for hits resolved before processing could fire it
        let unprocessed: Vec<TaskIdx> = hits
            .iter()
            .map(|(t, _)| *t)
            .filter(|&t| !self.processor.hashes.is_processed(t))
            .collect();
        let results = self
            .finalize_cache_hits(hits, Some((group_id, &unprocessed)))
            .await?;
        // Replayed from the cache, so not written back
        self.post_run_steps_after(&results, None, false, true, group_id)
            .await?;
        Ok(results)
    }

    /// Writes each result to the local cache, in parallel, pinned until
    /// its upload ends, as `DbCache.put` does. Returns what it stored
    /// locally, and each task that failed to store or upload.
    pub(super) async fn cache_results(&self, results: &[TaskResult]) -> (Vec<CachedTask>, Failed) {
        if results.is_empty() {
            return (vec![], vec![]);
        }
        let hashes: Vec<String> = results
            .iter()
            .filter_map(|r| self.hash(self.graph.idx(&r.task_id)?))
            .collect();
        let cache = Arc::clone(&self.cache);
        let each_failed = |e: anyhow::Error, failed: &mut Failed| {
            for r in results {
                if !failed.iter().any(|(id, _)| *id == r.task_id) {
                    failed.push((r.task_id.clone(), anyhow!("{e:#}")));
                }
            }
        };
        let pinned = blocking({
            let (cache, hashes) = (Arc::clone(&cache), hashes.clone());
            move || cache.pin(hashes)
        })
        .await;
        if let Err(e) = pinned {
            let mut failed = vec![];
            each_failed(e, &mut failed);
            return (vec![], failed);
        }
        let (cached, mut failed) = self.put_and_upload(results).await;
        if let Err(e) = blocking(move || cache.unpin(hashes)).await {
            each_failed(e, &mut failed);
        }
        (cached, failed)
    }

    async fn put_and_upload(&self, results: &[TaskResult]) -> (Vec<CachedTask>, Failed) {
        let remote = self.cache_state.remote();
        let puts = futures::stream::iter(results).map(|r| async move {
            let put = async {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                let terminal_output = r.terminal_output.clone().ok_or_else(|| {
                    anyhow!("Task {} has no terminal output to cache.", r.task_id)
                })?;
                let hash = self
                    .hash(t)
                    .ok_or_else(|| anyhow!("Task {} has no hash to cache under.", r.task_id))?;
                let cache = Arc::clone(&self.cache);
                let outputs = self.graph[t].outputs.clone();
                let code = r.code as i16;
                let written = with_retries({
                    let (hash, terminal_output) = (hash.clone(), terminal_output.clone());
                    move || cache.put(hash.clone(), terminal_output.clone(), outputs.clone(), code)
                })
                .await?;
                if self.daemon.is_some() {
                    self.cache_state.add_output_files(t, written.files);
                }
                let links = !written.outputs_below_a_link.is_empty();
                let upload = (!links).then_some((hash, terminal_output));
                let cached = CachedTask {
                    task_id: r.task_id.clone(),
                    code: r.code,
                    expanded_outputs: written.expanded_outputs,
                    outputs_below_a_link: written.outputs_below_a_link,
                };
                anyhow::Ok((cached, upload))
            };
            (r.task_id.clone(), put.await)
        });
        let mut written: Vec<(CachedTask, Option<(String, String)>)> = vec![];
        let mut failed = vec![];
        let puts = puts.buffer_unordered(self.cache_concurrency());
        for (id, put) in puts.collect::<Vec<_>>().await {
            match put {
                Ok(put) => written.push(put),
                Err(e) => failed.push((id, e)),
            }
        }
        if let Some(remote) = &remote {
            // Uncapped, as postRunSteps' Promise.all over `cache.put`
            let cache_directory = self.cache.cache_directory();
            let uploads = written.iter().filter_map(|(cached, upload)| {
                let (hash, terminal_output) = upload.as_ref()?;
                let cache_directory = &cache_directory;
                Some(async move {
                    let stored = retrying(|| {
                        remote.store(
                            hash.clone(),
                            cache_directory.clone(),
                            terminal_output.clone(),
                            cached.code as u32,
                        )
                    })
                    .await;
                    let Err(e) = stored else {
                        return None;
                    };
                    let id = &cached.task_id;
                    let failed = self.remote_cache_failed(e, "write to", id).await;
                    failed.err().map(|e| (id.clone(), e))
                })
            });
            failed.extend(join_all(uploads).await.into_iter().flatten());
        }
        let cached = written.into_iter().map(|(cached, _)| cached).collect();
        (cached, failed)
    }

    /// `remoteCacheRetrieveConcurrency`: `--parallel`, 10 when unset, at most 16
    pub(super) fn cache_concurrency(&self) -> usize {
        match self.config.parallel {
            0 => 10,
            n => n.min(16),
        }
    }

    /// The remote half of `DbCache.getBatch`
    pub(super) async fn remote_cache_hits(
        &self,
        remote: &dyn RemoteCache,
        misses: &[TaskIdx],
    ) -> anyhow::Result<Vec<(TaskIdx, CacheHit)>> {
        let cache_directory = self.cache.cache_directory();
        // One at a time, as JS's sync applyRemoteCacheResults: outputs may nest
        let applying = &tokio::sync::Mutex::new(());
        let lookups = futures::stream::iter(misses).map(|&t| {
            let cache_directory = cache_directory.clone();
            async move {
                let id = &self.graph[t].id;
                let hash = self.hash(t).expect("queried tasks have hashes");
                let result = match remote.retrieve(hash.clone(), cache_directory).await {
                    Ok(Some(result)) => result,
                    Ok(None) => return Ok(None),
                    Err(e) => return self.remote_cache_failed(e, "read from", id).await.map(|_| None),
                };
                let code = result.code.into();
                let cache = Arc::clone(&self.cache);
                let outputs = self.graph[t].outputs.clone();
                let applied = {
                    let _one = applying.lock().await;
                    blocking(move || cache.apply_remote(hash, result, outputs)).await?
                };
                match applied {
                    Some(terminal_output) => Ok(Some((
                        t,
                        CacheHit {
                            code,
                            terminal_output,
                            local: None,
                        },
                    ))),
                    None => {
                        let why = "One of its outputs is a symlink, or contains a symlink that points outside the workspace.";
                        tracing::warn!("Ignoring the remote cache result for {id}\n\n{why}");
                        Ok(None)
                    }
                }
            }
        });
        // Stops at the first fatal error, where mapWithConcurrency's promise rejects
        let found: Vec<_> = lookups
            .buffer_unordered(self.cache_concurrency())
            .try_collect()
            .await?;
        Ok(found.into_iter().flatten().collect())
    }

    /// `handleRemoteCacheError`: a fatal error is returned, the rest warn.
    /// Returned from a read it stops the run; from a write it fails the task.
    pub(super) async fn remote_cache_failed(
        &self,
        e: ::napi::Error,
        operation: &str,
        task_id: &str,
    ) -> anyhow::Result<()> {
        if e.status == ::napi::Status::InvalidArg {
            return Err(anyhow!(e.reason.clone()));
        }
        let consequence = if operation == "read from" {
            "The task will be run locally instead."
        } else {
            "The task is cached locally, but other machines will not get a cache hit for it."
        };
        tracing::warn!(
            "Failed to {operation} the remote cache for {task_id}\n\n{}\n\n{consequence}",
            e.reason
        );
        Ok(())
    }

    pub(super) fn results_to_cache(&self, results: &[TaskResult]) -> Vec<TaskResult> {
        results
            .iter()
            .filter(|r| {
                !r.status.is_cache_hit()
                    && r.status != TaskStatus::Skipped
                    && r.status != TaskStatus::Stopped
            })
            .map(|r| TaskResult {
                code: if r.status == TaskStatus::Success {
                    0
                } else {
                    1
                },
                ..r.clone()
            })
            .filter(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                self.should_cache_task_result(t, r.code)
            })
            .collect()
    }

    /// The end of `cache.put`, less its upload: each outputs notice, then the
    /// warnings for outputs below a link
    pub(super) async fn finish_puts(&self, cached: &[CachedTask]) -> anyhow::Result<()> {
        let notices = cached.iter().map(|c| {
            self.host.task_outputs(TaskOutputsUpdate {
                task_id: c.task_id.clone(),
                outputs: c.expanded_outputs.clone(),
            })
        });
        join_all(notices)
            .await
            .into_iter()
            .collect::<anyhow::Result<Vec<()>>>()?;
        for c in cached {
            if !c.outputs_below_a_link.is_empty() {
                let outputs: Vec<String> = c
                    .outputs_below_a_link
                    .iter()
                    .map(|o| format!("- {o}"))
                    .collect();
                tracing::warn!(
                    "Not caching {}\n\nThese outputs are inside a symlinked directory, so they cannot be cached:\n{}",
                    c.task_id,
                    outputs.join("\n")
                );
            }
        }
        Ok(())
    }

    /// Leaves each run task's output at its terminal output path, written
    /// once, and records its size
    pub(super) async fn persist_terminal_outputs(
        &self,
        results: &[TaskResult],
        cached: &[CachedTask],
    ) -> anyhow::Result<()> {
        let mut writes = vec![];
        let mut records = vec![];
        let cached: HashSet<&str> = cached.iter().map(|c| c.task_id.as_str()).collect();
        {
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                // A task that failed before it was hashed has no path to write to
                let (Some(output), Some(hash)) = (&r.terminal_output, self.processor.hashes.get(t))
                else {
                    continue;
                };
                if r.status == TaskStatus::Skipped
                    || r.status.is_cache_hit()
                    || cached.contains(r.task_id.as_str())
                    || self.cache_state.unrestored(t)
                {
                    continue;
                }
                if self.cache_state.persist(t) {
                    writes.push((hash.clone(), output.clone()));
                }
                records.push((hash, output.len() as u64));
            }
        }
        if records.is_empty() {
            return Ok(());
        }
        let cache = Arc::clone(&self.cache);
        blocking(move || {
            for (hash, output) in writes {
                cache.write_terminal_output(&hash, &output)?;
            }
            cache.record_terminal_outputs(records)
        })
        .await
    }
}

const REJECT_UNKNOWN_LOCAL_CACHE: &str = "NX_REJECT_UNKNOWN_LOCAL_CACHE=0 is not supported with the new database cache. Read more at https://nx.dev/deprecated/legacy-cache#nxrejectunknownlocalcache.";

/// `dbCacheEnabled`'s `logger.warn`, which the TUI swallows
pub fn db_cache_enabled(colors: bool, tui: bool) {
    let var = std::env::var("NX_REJECT_UNKNOWN_LOCAL_CACHE");
    if tui || !matches!(var.as_deref(), Ok("0" | "false")) {
        return;
    }
    logger_warn(REJECT_UNKNOWN_LOCAL_CACHE, colors);
}

/// `logger.warn`
pub fn logger_warn(message: &str, colors: bool) {
    let text = paint("bold", &paint("yellow", message, colors), colors);
    crate::native::terminal::send(vec![crate::native::terminal::Piece::Text {
        text: format!("{text}\n").into_bytes(),
        stderr: true,
    }]);
}
