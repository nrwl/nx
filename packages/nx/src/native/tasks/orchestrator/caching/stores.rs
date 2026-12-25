//! The caches a run reads and writes: the local one, the remote ones, and
//! the daemon's record of which outputs are on disk

use std::future::Future;

use tokio::runtime::Handle;

use super::*;
use crate::cache::errors::HttpRemoteCacheErrors;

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
        let dir =
            crate::cache::cache::batch_outputs_path(std::path::Path::new(&self.cache_directory()));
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
        crate::cache::cache::sweep_batch_outputs(self.cache_directory.clone().into())
    }
}

/// `PIN_HOLDER` in tasks-runner/cache.ts: this process's pins
fn pin_holder() -> String {
    format!("nx:{}", std::process::id())
}

/// Why a remote cache call failed: a fatal error stops the run or fails the
/// task, and any other only warns
#[derive(Debug, Clone)]
pub struct RemoteCacheError {
    pub fatal: bool,
    pub message: String,
}

impl RemoteCacheError {
    pub fn fatal(message: impl Into<String>) -> Self {
        Self {
            fatal: true,
            message: message.into(),
        }
    }

    pub fn recoverable(message: impl Into<String>) -> Self {
        Self {
            fatal: false,
            message: message.into(),
        }
    }
}

impl From<HttpRemoteCacheErrors> for RemoteCacheError {
    fn from(error: HttpRemoteCacheErrors) -> Self {
        Self {
            fatal: error.is_fatal(),
            message: error.to_string(),
        }
    }
}

impl From<anyhow::Error> for RemoteCacheError {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast::<HttpRemoteCacheErrors>() {
            Ok(error) => error.into(),
            Err(error) => Self::recoverable(error.to_string()),
        }
    }
}

/// A remote cache: the self-hosted HTTP one, or one only JS can load
pub trait RemoteCache {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, Result<Option<CachedResult>, RemoteCacheError>>;
    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, Result<bool, RemoteCacheError>>;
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

/// A client whose calls run on a multi-thread runtime that outlives this run's
pub struct OnRuntime<T> {
    pub inner: T,
    pub runtime: Handle,
}

impl<T> OnRuntime<T> {
    /// Runs `work` there; `dropped` is the error if it never finishes
    fn run<R: Send + 'static, E: Send + 'static>(
        &self,
        work: impl Future<Output = Result<R, E>> + Send + 'static,
        dropped: impl FnOnce() -> E + 'static,
    ) -> LocalBoxFuture<'static, Result<R, E>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.runtime.spawn(async move {
            let _ = tx.send(work.await);
        });
        async move { rx.await.unwrap_or_else(|_| Err(dropped())) }.boxed_local()
    }
}

fn dropped_daemon_request() -> anyhow::Error {
    anyhow!("The daemon request was dropped")
}

/// The client's connection outlives this run's runtime
impl OutputsDaemon for OnRuntime<DaemonClient> {
    fn outputs_match(
        &self,
        data: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<Vec<bool>>> {
        let client = self.inner.clone();
        let request = async move {
            let request = DaemonRequest::OutputsHashesMatchBatch { data };
            Ok(client.request(request, None).await?)
        };
        self.run(request, dropped_daemon_request)
    }

    fn record_outputs(
        &self,
        data: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<()>> {
        let client = self.inner.clone();
        let request = async move {
            let request = DaemonRequest::RecordOutputsHashBatch { data };
            client.request_raw(request, None).await?;
            Ok(())
        };
        self.run(request, dropped_daemon_request)
    }
}

fn dropped_remote_cache_call() -> RemoteCacheError {
    RemoteCacheError::recoverable("The remote cache call was dropped")
}

/// Packing and unpacking block, so they need the multi-thread runtime
impl RemoteCache for OnRuntime<Arc<HttpRemoteCache>> {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, Result<Option<CachedResult>, RemoteCacheError>> {
        let http = Arc::clone(&self.inner);
        let call = async move { Ok(http.retrieve(hash, cache_directory.into()).await?) };
        self.run(call, dropped_remote_cache_call)
    }

    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, Result<bool, RemoteCacheError>> {
        let http = Arc::clone(&self.inner);
        let call = async move {
            let directory = cache_directory.into();
            Ok(http.store(hash, directory, terminal_output, code).await?)
        };
        self.run(call, dropped_remote_cache_call)
    }
}

/// Where local misses are fetched from and new entries uploaded to
pub(in crate::tasks::orchestrator) type Remote = Rc<dyn RemoteCache>;

/// Nx Cloud and the npm-package caches, which JS loads. JS answers a failure
/// it degrades with `error`, and throws one `handleRemoteCacheError` rethrows
pub(in crate::tasks::orchestrator) struct JsRemoteCache(
    pub(in crate::tasks::orchestrator) Rc<dyn Host>,
);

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
    ) -> LocalBoxFuture<'static, Result<Option<JsCachedResult>, RemoteCacheError>> {
        let host = Rc::clone(&self.0);
        async move {
            let reply = host
                .call(kind, payload)
                .await
                // `remote_cache_failed` passes a fatal error on
                .map_err(|e| RemoteCacheError::fatal(format!("{e:#}")))?;
            let reply: JsRemoteReply = serde_json::from_value(reply)
                .map_err(|e| RemoteCacheError::fatal(e.to_string()))?;
            match reply.error {
                Some(message) => Err(RemoteCacheError::recoverable(message)),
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
    ) -> LocalBoxFuture<'static, Result<Option<CachedResult>, RemoteCacheError>> {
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
    ) -> LocalBoxFuture<'static, Result<bool, RemoteCacheError>> {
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
