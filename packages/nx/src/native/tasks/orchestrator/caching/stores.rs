//! The caches a run reads and writes: the local one, the remote ones, and
//! the daemon's record of which outputs are on disk

use super::*;

/// The local cache: `NxCache`, shared with JS. Its calls block, so they run
/// off this thread.
pub trait LocalCache: Send + Sync {
    fn cache_directory(&self) -> String;
    /// `temporaryOutputPath`: where a run writes a task's terminal output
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
    /// Moves terminal output files written without a cache entry to where they
    /// are read, and records them by size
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
        self.get_run_output_path(hash.to_string())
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

pub(in crate::native::tasks::orchestrator) fn on_napi_runtime<T: Send + 'static>(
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
pub(in crate::native::tasks::orchestrator) type Remote = Rc<dyn RemoteCache>;

/// Nx Cloud and the npm-package caches, which JS loads. JS answers a failure
/// it degrades with `error`, and throws one `handleRemoteCacheError` rethrows
pub(in crate::native::tasks::orchestrator) struct JsRemoteCache(
    pub(in crate::native::tasks::orchestrator) Rc<dyn Host>,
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
