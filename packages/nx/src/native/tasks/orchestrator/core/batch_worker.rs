//! A batch's worker, forked and read here as `forkProcessForBatch` and
//! `BatchProcess` do. JS still renders what it reports, as `runBatch` does.

use std::io::Write;
use std::rc::Rc;
use std::sync::Arc;

use futures::FutureExt;
use tokio::sync::oneshot;

use crate::native::profiler;

use super::super::host::{BatchEnd, BatchFork};
use super::Orchestrator;
use super::batch::BatchGraph;
use super::node_fork::{self, NodeChild};
use super::plain_child;
use super::run_commands::{DRAIN_AFTER_EXIT, Pipe, signal_to_code};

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
    /// Once the results are in, JS reads the file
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

/// What the watcher needs of the batch, owned
#[derive(Clone)]
struct WorkerBatch {
    id: String,
    executor_name: String,
}

impl Orchestrator {
    /// The times `applyBatchTaskResult` sets from a `CompleteTask` message
    pub(super) fn set_batch_task_times(&self, json: &str) {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Times {
            start_time: Option<f64>,
            end_time: Option<f64>,
        }
        #[derive(serde::Deserialize)]
        struct Complete {
            task: String,
            result: Times,
        }
        if let Ok(Complete { task, result }) = serde_json::from_str(json)
            && let Some(t) = self.graph.idx(&task)
        {
            self.set_times(t, result.start_time, result.end_time);
        }
    }

    /// Resolves once the worker reports its results or ends without them. A
    /// worker that lingers is read until it exits, and killed at cleanup.
    pub(super) async fn fork_batch_worker(
        self: &Rc<Self>,
        batch: &BatchGraph,
        fork: BatchFork,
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
        self.live_pids().lock().unwrap().insert(pid);
        self.batch_pids.lock().unwrap().insert(pid);
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_batch(batch.id.clone(), self.ids(&batch.tasks), pid as i32);
        }
        let worker = WorkerBatch {
            id: batch.id.clone(),
            executor_name: batch.executor_name.clone(),
        };
        let (end_tx, end_rx) = oneshot::channel();
        let this = Rc::clone(self);
        self.spawn(async move {
            let mut end_tx = Some(end_tx);
            let mut capture = fork.capture_path.clone().map(Capture::new);
            let watched = this
                .watch_batch_worker(&worker, node, fork, &mut capture, &mut end_tx)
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
                            self.set_batch_task_times(&message.json);
                            self.calls().batch_task_result(&message.json).await?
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

    /// Hands JS the batch's end once what the worker wrote before it is
    /// captured; JS owns the capture from then on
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
            // The file is JS's now: what comes after the results is dropped
            Some(capture) if capture.closed => {}
            Some(capture) if !capture.failed => {
                if let Err(e) = capture.write(text) {
                    capture.failed = true;
                    let calls = self.calls();
                    calls
                        .batch_capture_failed(&batch.executor_name, &e.to_string())
                        .await?;
                    calls.write_task_output(text, stderr).await?;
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
