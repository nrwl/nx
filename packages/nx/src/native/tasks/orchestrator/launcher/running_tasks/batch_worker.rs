//! A batch's worker, forked and read here as `forkProcessForBatch` and
//! `BatchProcess` do. `batch_output` renders what it reports.

use std::collections::HashMap;
use std::io::Write;
use std::rc::Rc;
use std::sync::Arc;

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use tokio::sync::oneshot;

use crate::native::profiler;

use super::child::{Pipe, signal_to_code};
use super::{DRAIN_AFTER_EXIT, TaskLauncher};
use crate::native::tasks::batch_graph::BatchGraph;
use crate::native::tasks::graph::{IndexedTaskGraph, TaskIdx};
use crate::native::tasks::orchestrator::host::{BatchEnd, BatchFork, EdgePayload, ForkJson};
use crate::native::tasks::orchestrator::invocation_ancestors;
use crate::native::tasks::types::TaskGraphEdge;
use nx_child_process::node_fork::{self, NodeChild};
use nx_child_process::plain_child;

/// `BatchMessageType`
const COMPLETE_TASK: u64 = 1;
const COMPLETE_BATCH_EXECUTION: u64 = 2;
const RUN_TASKS: u64 = 0;

/// `BatchProcess`'s capture, opened on the first chunk
struct Capture {
    path: String,
    file: Option<std::fs::File>,
    /// What reached it stays; the rest goes to the terminal
    failed: bool,
    /// Once the results are in, the fold reads the file
    closed: bool,
}

impl Capture {
    fn new(path: String) -> Self {
        Capture {
            path,
            file: None,
            failed: false,
            closed: false,
        }
    }

    fn write(&mut self, text: &str) -> std::io::Result<()> {
        if self.file.is_none() {
            let path = std::path::Path::new(&self.path);
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            self.file = Some(std::fs::File::create(path)?);
        }
        self.file.as_mut().unwrap().write_all(text.as_bytes())
    }

    fn opened_path(&self) -> Option<String> {
        self.file.as_ref().map(|_| self.path.clone())
    }
}

/// What a batch's worker is forked with, given where anything may batch
#[derive(Clone)]
pub struct BatchWorker {
    /// `forkedNodeArgv(workerPath)`
    pub argv: Vec<String>,
    /// `getEnvVariablesForBatchProcess`
    pub env: HashMap<String, String>,
}

// The env's values may be secrets
impl std::fmt::Debug for BatchWorker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BatchWorker")
            .field("argv", &self.argv)
            .field("env", &format_args!("{} vars", self.env.len()))
            .finish()
    }
}

/// `mintBatchCapturePath`'s key: unique within the process and across runs
fn batch_capture_key(batch_id: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut name = String::with_capacity(batch_id.len());
    for c in batch_id.chars() {
        match c.is_ascii_alphanumeric() {
            true => name.push(c),
            false if !name.ends_with('-') => name.push('-'),
            false => {}
        }
    }
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let nonce: [u8; 4] = rand::random();
    let nonce: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
    format!("{name}-{}-{seq}-{nonce}", std::process::id())
}

/// The `batchTaskGraph` `forkProcessForBatch` sends, as JSON: each task as
/// `run_task_graph`, the pruned run task graph's JSON, holds it
fn task_graph_json(
    batch: &BatchGraph,
    graph: &IndexedTaskGraph,
    run_task_graph: &str,
) -> Result<String, String> {
    #[derive(serde::Deserialize)]
    struct RunTasks<'a> {
        #[serde(borrow)]
        tasks: HashMap<String, &'a serde_json::value::RawValue>,
    }
    let run: RunTasks = serde_json::from_str(run_task_graph).map_err(|e| e.to_string())?;
    let id = |t: TaskIdx| serde_json::to_string(graph.id(t)).expect("a string");
    let edges = |all: &[Vec<TaskGraphEdge>]| {
        let by_task: Vec<String> = batch
            .tasks
            .iter()
            .zip(all)
            .map(|(&t, edges)| {
                let edges: Vec<EdgePayload> = edges.iter().map(Into::into).collect();
                format!(
                    "{}:{}",
                    id(t),
                    serde_json::to_string(&edges).expect("edges")
                )
            })
            .collect();
        format!("{{{}}}", by_task.join(","))
    };
    let mut tasks = Vec::with_capacity(batch.tasks.len());
    for &t in &batch.tasks {
        let json = run
            .tasks
            .get(graph.id(t))
            .ok_or_else(|| format!("{} is not in the task graph", graph.id(t)))?;
        tasks.push(format!("{}:{}", id(t), json.get()));
    }
    let roots: Vec<String> = batch.roots.iter().map(|&t| id(t)).collect();
    Ok(format!(
        r#"{{"tasks":{{{}}},"dependencies":{},"continuousDependencies":{},"roots":[{}]}}"#,
        tasks.join(","),
        edges(&batch.dependencies),
        edges(&batch.continuous_dependencies),
        roots.join(",")
    ))
}

/// What the watcher needs of the batch, owned
#[derive(Clone)]
struct WorkerBatch {
    id: String,
    executor_name: String,
}

impl TaskLauncher {
    /// `runBatch`'s fork, built here. `ready` runs once it is built and
    /// says whether to still fork it; `None` when it says not to
    pub(in crate::native::tasks::orchestrator) async fn run_batch(
        self: &Rc<Self>,
        batch: &BatchGraph,
        capture: bool,
        ready: impl FnOnce() -> bool,
        on_task_result: impl Fn(String) -> LocalBoxFuture<'static, anyhow::Result<()>> + 'static,
    ) -> anyhow::Result<Option<BatchEnd>> {
        let fork = self.batch_fork(batch, capture).await?;
        if !ready() {
            return Ok(None);
        }
        Ok(Some(self.fork_batch(batch, fork, on_task_result).await))
    }

    /// `forkProcessForBatch`'s fork, and the capture `BatchProcess` writes
    /// where the output is not printed as it comes
    async fn batch_fork(
        self: &Rc<Self>,
        batch: &BatchGraph,
        capture: bool,
    ) -> anyhow::Result<BatchFork> {
        let Some(worker) = &self.config.batch_worker else {
            anyhow::bail!("Nx did not ready {} to run as a batch", batch.id);
        };
        let (full_task_graph, run_task_graph, project_graph) = futures::try_join!(
            self.fork_json(ForkJson::FullTaskGraph),
            self.fork_json(ForkJson::TaskGraph),
            self.fork_json(ForkJson::ProjectGraph)
        )
        .map_err(|e| anyhow::anyhow!(e))?;
        let task_graph =
            task_graph_json(batch, &self.graph, &run_task_graph).map_err(|e| anyhow::anyhow!(e))?;
        let message = format!(
            r#"{{"type":0,"executorName":{},"projectGraph":{project_graph},"batchTaskGraph":{task_graph},"fullTaskGraph":{full_task_graph}}}"#,
            serde_json::to_string(&batch.executor_name)?,
        );
        let mut env = worker.env.clone();
        env.insert("NX_FORKED_TASK_EXECUTOR".into(), "true".into());
        let tasks = batch.tasks.iter().map(|&t| {
            (
                self.graph.id(t).to_string(),
                self.statics[t].overrides_hash.clone(),
            )
        });
        env.insert(
            invocation_ancestors::ENV_KEY.into(),
            invocation_ancestors::serialize_invocation_ancestors(
                &self.config.process_env.0,
                &self.config.workspace_root.to_string_lossy(),
                tasks,
            ),
        );
        Ok(BatchFork {
            argv: worker.argv.clone(),
            cwd: self.config.fork_cwd.clone(),
            env,
            message,
            capture_path: capture
                .then(|| self.cache.batch_output_path(&batch_capture_key(&batch.id))),
        })
    }

    /// Resolves once the worker reports its results or ends without them. A
    /// worker that lingers is read until it exits, and killed at cleanup.
    pub(in crate::native::tasks::orchestrator) async fn fork_batch(
        self: &Rc<Self>,
        batch: &BatchGraph,
        fork: BatchFork,
        on_task_result: impl Fn(String) -> LocalBoxFuture<'static, anyhow::Result<()>> + 'static,
    ) -> BatchEnd {
        let spawn_start = profiler::start();
        let forked = node_fork::fork(&fork.argv, &fork.cwd, &fork.env, false);
        profiler::record("orchestrator:spawn", spawn_start);
        let node = match forked {
            Ok(node) => node,
            Err(e) => {
                return BatchEnd {
                    error: Some(format!(
                        "spawn {} {e}",
                        fork.argv.first().map_or("", String::as_str)
                    )),
                    ..Default::default()
                };
            }
        };
        let pid = node.child.pid;
        self.live_pids().lock().unwrap().insert(pid, true);
        self.batch_pids.lock().unwrap().insert(pid, true);
        if let Some(task_processes) = &self.config.task_processes {
            let ids = batch.tasks.iter().map(|&t| self.id(t)).collect();
            task_processes.register_batch(batch.id.clone(), ids, pid as i32);
        }
        let worker = WorkerBatch {
            id: batch.id.clone(),
            executor_name: batch.executor_name.clone(),
        };
        let (end_tx, end_rx) = oneshot::channel();
        let this = Rc::clone(self);
        self.spawn_task(async move {
            let mut end_tx = Some(end_tx);
            let mut capture = fork.capture_path.clone().map(Capture::new);
            let watched = this
                .watch_batch_worker(
                    &worker,
                    node,
                    fork,
                    &on_task_result,
                    &mut capture,
                    &mut end_tx,
                )
                .await;
            if let (Err(e), Some(tx)) = (watched, end_tx) {
                let _ = tx.send(BatchEnd {
                    error: Some(format!("{e:#}")),
                    captured_output_path: capture.as_ref().and_then(Capture::opened_path),
                    ..Default::default()
                });
            }
        });
        end_rx.await.unwrap_or_else(|_| BatchEnd {
            error: Some(format!("\"{}\" stopped being watched", batch.executor_name)),
            ..Default::default()
        })
    }

    async fn watch_batch_worker(
        &self,
        batch: &WorkerBatch,
        node: NodeChild,
        fork: BatchFork,
        on_task_result: &dyn Fn(String) -> LocalBoxFuture<'static, anyhow::Result<()>>,
        capture: &mut Option<Capture>,
        end_tx: &mut Option<oneshot::Sender<BatchEnd>>,
    ) -> anyhow::Result<()> {
        let NodeChild {
            child,
            mut messages,
            sender,
        } = node;
        let pid = child.pid;
        let (live_pids, batch_pids) = (Arc::clone(self.live_pids()), Arc::clone(&self.batch_pids));
        let (stdout, stderr, mut exit) = child.watch(move || {
            live_pids.lock().unwrap().remove(&pid);
            batch_pids.lock().unwrap().remove(&pid);
        });

        let mut stdout = Pipe::new(stdout);
        let mut stderr = Pipe::new(stderr);
        // Sent while the output is read: a worker blocked writing a full pipe
        // reads no messages
        let message = fork.message;
        let sending = async move {
            let mut sender = sender;
            let _ = sender.send(&message).await;
            sender
        };
        tokio::pin!(sending);
        let mut sender: Option<node_fork::IpcSender> = None;
        let mut code = None;
        let drain = tokio::time::sleep(std::time::Duration::MAX);
        tokio::pin!(drain);

        while code.is_none() || stdout.open() || stderr.open() || messages.open() {
            tokio::select! {
                biased;
                // A worker reports a task, then goes straight on to the next one's output
                message = messages.recv(), if messages.open() => {
                    let message = match message {
                        Some(Ok(message)) => message,
                        Some(Err(e)) => {
                            // Node would throw: the batch fails, not waits on a message it lost
                            let error = format!(
                                "\"{}\" sent a message that is not JSON: {e}",
                                batch.executor_name
                            );
                            self.end_batch(batch, [&mut stdout, &mut stderr], capture, end_tx, BatchEnd {
                                error: Some(error),
                                ..Default::default()
                            })
                            .await?;
                            if let Some(sender) = sender.as_mut() {
                                sender.disconnect();
                            }
                            continue;
                        }
                        None => continue,
                    };
                    match message.kind {
                        Some(COMPLETE_TASK) => {
                            on_task_result(message.json).await?
                        }
                        Some(COMPLETE_BATCH_EXECUTION) => {
                            self.end_batch(batch, [&mut stdout, &mut stderr], capture, end_tx, BatchEnd {
                                message: Some(message.json),
                                ..Default::default()
                            })
                            .await?;
                            // One batch per worker; an open channel would keep it alive
                            if let Some(sender) = sender.as_mut() {
                                sender.disconnect();
                            }
                            messages.close();
                        }
                        Some(RUN_TASKS) => {}
                        _ => self.calls().send_to_parent(&message.json).await?,
                    }
                }
                text = stdout.read(), if stdout.open() => {
                    self.batch_output(batch, &text, false, capture).await?;
                }
                text = stderr.read(), if stderr.open() => {
                    self.batch_output(batch, &text, true, capture).await?;
                }
                sent = &mut sending, if sender.is_none() => {
                    sender = Some(sent);
                    if end_tx.is_none() {
                        sender.as_mut().unwrap().disconnect();
                    }
                }
                _ = exit.exited(), if code.is_none() => {
                    // Before the reap frees the pid for reuse
                    self.live_pids().lock().unwrap().remove(&pid);
                    self.batch_pids.lock().unwrap().remove(&pid);
                    let status = exit.reap();
                    code = Some(status.map_or(1, |status| signal_to_code(&status)));
                    // A descendant can hold the pipes, or the channel, open
                    drain.as_mut().reset(tokio::time::Instant::now() + DRAIN_AFTER_EXIT);
                }
                _ = &mut drain, if code.is_some() => break,
            }
        }
        for (pipe, is_stderr) in [(&mut stdout, false), (&mut stderr, true)] {
            let text = pipe.carry.flush();
            self.batch_output(batch, &text, is_stderr, capture).await?;
        }

        // Exit 0 too, where JS's `getResults` would wait forever
        if let Some(tx) = end_tx.take() {
            let code = code.unwrap_or(1);
            let _ = tx.send(BatchEnd {
                message: None,
                error: Some(format!(
                    "\"{}\" exited unexpectedly with code: {code}",
                    batch.executor_name
                )),
                captured_output_path: capture.as_ref().and_then(Capture::opened_path),
            });
        }
        Ok(())
    }

    /// Hands over the batch's end once what the worker wrote before it is
    /// captured; the capture is closed from then on
    async fn end_batch(
        &self,
        batch: &WorkerBatch,
        pipes: [&mut Pipe<plain_child::Output>; 2],
        capture: &mut Option<Capture>,
        end_tx: &mut Option<oneshot::Sender<BatchEnd>>,
        end: BatchEnd,
    ) -> anyhow::Result<()> {
        for (pipe, is_stderr) in pipes.into_iter().zip([false, true]) {
            while pipe.open() {
                let Some(text) = pipe.read().now_or_never() else {
                    break;
                };
                self.batch_output(batch, &text, is_stderr, capture).await?;
            }
        }
        if let Some(capture) = capture.as_mut() {
            capture.closed = true;
        }
        if let Some(tx) = end_tx.take() {
            let _ = tx.send(BatchEnd {
                captured_output_path: capture.as_ref().and_then(Capture::opened_path),
                ..end
            });
        }
        Ok(())
    }

    /// A worker's output: captured, or written as it comes, and in the batch's
    /// TUI pane either way
    async fn batch_output(
        &self,
        batch: &WorkerBatch,
        text: &str,
        stderr: bool,
        capture: &mut Option<Capture>,
    ) -> anyhow::Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        match capture {
            // Closed with the results: what comes after them is dropped
            Some(capture) if capture.closed => {}
            Some(capture) if !capture.failed => {
                if let Err(e) = capture.write(text) {
                    capture.failed = true;
                    // `BatchProcess`'s warning
                    tracing::warn!(
                        "Could not capture batch output for {}\n\n{e}\nStreaming the rest of it live instead.",
                        batch.executor_name
                    );
                    self.calls().write_task_output(text, stderr).await?;
                }
            }
            _ => self.calls().write_task_output(text, stderr).await?,
        }
        if let Some(tui) = &self.config.tui {
            let _ = tui.append_batch_output(batch.id.clone(), text.to_string());
        }
        Ok(())
    }
}
