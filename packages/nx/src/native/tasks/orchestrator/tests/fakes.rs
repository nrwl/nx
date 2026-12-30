//! The other fakes: a cache, hashing, remote cache, running tasks, TUI and daemon

use super::*;

impl LocalCache for FakeCache {
    fn cache_directory(&self) -> String {
        self.directory.clone().unwrap_or_else(|| "cache".into())
    }

    /// One file per hash; the real cache keeps one per run
    fn task_outputs_path(&self, hash: &str) -> String {
        let directory = self.cache_directory();
        let path = std::path::Path::new(&directory).join("terminalOutputs");
        path.join(hash).to_string_lossy().into_owned()
    }

    /// Ignores entries for tasks named `linked*`, as if an output linked outside
    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        _outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>> {
        let applying = self.applying.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_applying.fetch_max(applying, Ordering::SeqCst);
        std::thread::sleep(self.apply_delay);
        self.applying.fetch_sub(1, Ordering::SeqCst);
        Ok(result
            .terminal_output
            .filter(|_| !hash.starts_with("h-linked")))
    }

    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        if self.failing.contains(&"get_batch") {
            anyhow::bail!("get_batch failed");
        }
        std::thread::sleep(self.get_delay);
        Ok(hashes
            .iter()
            .map(|h| {
                self.hits.get(h).map(|(code, output)| CachedResult {
                    code: *code,
                    terminal_output: Some(output.clone()),
                    outputs_path: h.clone(),
                    size: None,
                })
            })
            .collect())
    }

    /// Fails on an `unrestorable*` task's entry, as on a read-only output
    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
        std::thread::sleep(self.restore_delay);
        let unrestorable =
            |e: &CacheRestore| e.cached_result.outputs_path.starts_with("h-unrestorable");
        if entries.iter().any(unrestorable) {
            anyhow::bail!("Permission denied (os error 13)");
        }
        Ok(entries
            .iter()
            .map(|_| {
                Some(vec![OutputFile {
                    path: "out".into(),
                    stamp: "1:1".into(),
                }])
            })
            .collect())
    }

    fn pin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        if self.failing.contains(&"pin") {
            anyhow::bail!("the disk is full");
        }
        if let Some(events) = &self.events {
            events
                .lock()
                .unwrap()
                .push(format!("pin {}", hashes.join(",")));
        }
        Ok(())
    }

    fn unpin(&self, hashes: Vec<String>) -> anyhow::Result<()> {
        if let Some(events) = &self.events {
            events
                .lock()
                .unwrap()
                .push(format!("unpin {}", hashes.join(",")));
        }
        Ok(())
    }

    fn put(
        &self,
        hash: String,
        _terminal_output: String,
        _outputs: Vec<String>,
        _code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        std::thread::sleep(self.put_delay);
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("put {hash}"));
        }
        // A `symlinked*` task's outputs sit below a link
        let below_a_link = hash.starts_with("h-symlinked");
        // Another run stored a `stored*` task's result first
        let already_stored = hash.starts_with("h-stored");
        self.puts.lock().unwrap().push(hash);
        Ok(CachedOutputs {
            expanded_outputs: if below_a_link {
                vec!["dist/out".into()]
            } else {
                vec![]
            },
            files: vec![],
            outputs_below_a_link: if below_a_link {
                vec!["dist/out".into()]
            } else {
                vec![]
            },
            already_stored,
        })
    }

    fn files_in_sync(&self) -> anyhow::Result<bool> {
        self.sync_checks.fetch_add(1, Ordering::SeqCst);
        Ok(!self.out_of_sync)
    }

    fn finish_run(&self) -> anyhow::Result<()> {
        self.finished_runs.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn record_terminal_outputs(&self, records: Vec<(String, u64)>) -> anyhow::Result<()> {
        self.recorded.lock().unwrap().extend(records);
        Ok(())
    }

    fn write_terminal_output(&self, hash: &str, output: &str) -> std::io::Result<()> {
        std::thread::sleep(self.keep_delay);
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("keep {hash}"));
        }
        if self.directory.is_some() {
            return std::fs::write(self.task_outputs_path(hash), output);
        }
        self.kept.lock().unwrap().insert(hash.into(), output.into());
        Ok(())
    }

    fn append_terminal_output(&self, hash: &str, text: &str) -> std::io::Result<()> {
        if self.directory.is_some() {
            let path = self.task_outputs_path(hash);
            let kept = std::fs::read_to_string(&path).unwrap_or_default();
            return std::fs::write(path, kept + text);
        }
        self.kept
            .lock()
            .unwrap()
            .entry(hash.into())
            .or_default()
            .push_str(text);
        Ok(())
    }

    fn terminal_output_size(&self, hash: &str) -> std::io::Result<u64> {
        if self.failing.contains(&"terminal_output_size") {
            return Err(std::io::Error::other("terminal_output_size failed"));
        }
        if self.directory.is_some() {
            return Ok(std::fs::metadata(self.task_outputs_path(hash))?.len());
        }
        let kept = self.kept.lock().unwrap();
        kept.get(hash)
            .map(|o| o.len() as u64)
            .ok_or_else(|| std::io::ErrorKind::NotFound.into())
    }
}

impl TaskHashing for FakeHashing {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        _collect_inputs: bool,
    ) -> anyhow::Result<SettledHashes> {
        self.envs.lock().unwrap().extend(envs);
        self.batches.lock().unwrap().push(task_ids.clone());
        Ok(task_ids
            .into_iter()
            .map(|id| {
                let again = || {
                    self.batches
                        .lock()
                        .unwrap()
                        .iter()
                        .flatten()
                        .filter(|i| **i == id)
                        .count()
                        > 1
                };
                if id.starts_with("unhashed-bad") || (id.starts_with("unhashed-late") && again()) {
                    return (id.clone(), Err(format!("Hashing {id} failed")));
                }
                let hash = PartialHash {
                    value: format!("p-{id}"),
                    details: json!({ "node": "v" }),
                    inputs: None,
                    command: None,
                };
                (id, Ok(hash))
            })
            .collect())
    }

    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()> {
        let rows = tasks.into_iter().map(|t| (t.hash, t.project, t.target));
        self.details.lock().unwrap().extend(rows);
        Ok(())
    }
}

impl RemoteCache for FakeRemote {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, napi::Result<Option<CachedResult>>> {
        self.retrieves.borrow_mut().push(hash.clone());
        let result = match self.retrieve_failure {
            Some(status) => Err(napi::Error::new(status, "the server is down")),
            None => Ok(self.hits.get(&hash).map(|(code, output)| CachedResult {
                code: *code,
                terminal_output: Some(output.clone()),
                outputs_path: format!("{cache_directory}/{hash}"),
                size: None,
            })),
        };
        futures::future::ready(result).boxed_local()
    }

    fn store(
        &self,
        hash: String,
        _cache_directory: String,
        _terminal_output: String,
        _code: u32,
    ) -> LocalBoxFuture<'static, napi::Result<bool>> {
        if let Some(events) = &self.events {
            events.lock().unwrap().push(format!("store {hash}"));
        }
        let rejected = self.rejected.contains(&hash.as_str());
        self.stores.borrow_mut().push(hash);
        if rejected {
            let unauthorized =
                napi::Error::new(napi::Status::InvalidArg, "Unauthorized: bad token");
            return futures::future::ready(Err(unauthorized)).boxed_local();
        }
        let failures = self.store_failures.get();
        self.store_failures.set(failures.saturating_sub(1));
        let (delay, storing, most) = (
            self.store_delay,
            Rc::clone(&self.storing),
            Rc::clone(&self.most_storing),
        );
        async move {
            storing.set(storing.get() + 1);
            most.set(most.get().max(storing.get()));
            tokio::time::sleep(delay).await;
            storing.set(storing.get() - 1);
            if failures > 0 {
                return Err(napi::Error::from_reason("the server is busy"));
            }
            Ok(true)
        }
        .boxed_local()
    }
}

impl RunningTasksTable for FakeRunningTasks {
    fn running(&self, _: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(vec![])
    }
    fn claim(&self, id: &str) -> anyhow::Result<()> {
        self.log("claimRow", id)
    }
    fn release(&self, id: &str) -> anyhow::Result<()> {
        self.log("releaseRow", id)
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(None)
    }
    fn publish(&self, id: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        self.log("publishReadiness", id)
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}

impl LifeCycle for FakeTui {
    fn start_command(&self, total: usize, _discrete: usize) -> Hook<'_> {
        self.hook(format!("startCommand {total}"))
    }

    fn command_failed(&self) {
        let _ = self.hook("endCommand false".into());
    }

    fn end_command<'a>(
        &'a self,
        _batch_logs: &'a [(String, String)],
        _ended: &'a mut Option<crate::native::tasks::life_cycles::CommandEnd>,
    ) -> Hook<'a> {
        async move {
            if self.0.tui {
                let summary = HostCalls(&*self.0).exit_summary().await;
                self.hook(format!("endCommand {}", summary.is_some()))
                    .await?;
            }
            Ok(())
        }
        .boxed_local()
    }

    fn start_tasks<'a>(&'a self, tasks: &'a [&'a Task], _group_id: usize, _now: f64) -> Hook<'a> {
        let ids: Vec<&str> = tasks.iter().map(|t| t.id.as_str()).collect();
        self.hook(format!("startTasks {}", ids.join(",")))
    }

    fn print_outputs<'a>(&'a self, outputs: &'a [Printed<'a>]) -> Hook<'a> {
        self.hook(Self::printed(outputs))
    }

    fn end_tasks<'a>(&'a self, ended: &'a TasksEnded<'a>) -> Hook<'a> {
        if !ended.shown.is_empty() {
            let _ = self.hook(Self::printed(ended.shown));
        }
        if ended.ended.is_empty() {
            return heard();
        }
        let ids: Vec<String> = ended
            .ended
            .iter()
            .map(|e| format!("{}={}", e.task.id, e.status.as_str()))
            .collect();
        self.hook(format!("endTasks {}", ids.join(",")))
    }

    fn set_task_statuses<'a>(&'a self, statuses: &'a [StatusUpdate]) -> Hook<'a> {
        self.set("setTaskStatuses", json!({ "statuses": statuses }))
    }

    fn set_task_readiness<'a>(&'a self, task_id: &'a str, status: TaskReadiness) -> Hook<'a> {
        let payload = json!({ "taskId": task_id, "status": status as u8 });
        self.set("setTaskReadiness", payload)
    }

    fn set_estimated_task_timings<'a>(&'a self, timings: &'a HashMap<String, f64>) -> Hook<'a> {
        self.set("setEstimatedTaskTimings", json!({ "timings": timings }))
    }
}

impl OutputsDaemon for FakeDaemon {
    fn outputs_match(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<Vec<bool>>> {
        let kept = entries.iter().map(|e| e.hash.starts_with("h-kept"));
        futures::future::ok(kept.collect()).boxed_local()
    }

    fn record_outputs(
        &self,
        entries: Vec<TaskOutputs>,
    ) -> LocalBoxFuture<'static, anyhow::Result<()>> {
        let hashes: Vec<&str> = entries.iter().map(|e| e.hash.as_str()).collect();
        let line = format!("daemonRecord {}", hashes.join(","));
        self.0.log.borrow_mut().push(line);
        self.0.recorded.borrow_mut().extend(entries);
        futures::future::ok(()).boxed_local()
    }
}

impl RunningTasksTable for ServeElsewhere {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        Ok(ids.iter().filter(|id| *id == "serve").cloned().collect())
    }
    fn claim(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn release(&self, _: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn readiness(&self, _: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(Some(self.0))
    }
    fn publish(&self, _: &str, _: TaskReadiness, _: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }
    fn ready_url(&self, _: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
}
