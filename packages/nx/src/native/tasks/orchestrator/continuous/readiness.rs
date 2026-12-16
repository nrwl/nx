//! Readiness of continuous tasks: waits, probes, verdicts and ready signals

use super::*;

impl Orchestrator {
    /// `waitForReadyDependencies`
    pub(in crate::native::tasks::orchestrator) async fn wait_for_ready_dependencies(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> Result<(), ReadinessError> {
        let id = self.id(task);
        let producers = self
            .config
            .ready_producers
            .get(&id)
            .cloned()
            .unwrap_or_default();
        for producer in producers {
            match self.producer_wait(&producer).await {
                ProducerWait::Invalid {
                    message,
                    invalid_ready_when,
                    row_wait,
                } => {
                    // An owner elsewhere runs it unchecked and marks its row
                    // failed, or drops the row; without a row nothing settles it
                    if !invalid_ready_when || self.graph.idx(&producer).is_some() {
                        return Err(ReadinessError::Other(message));
                    }
                    let owned = self
                        .poll_readiness_row(&producer, &row_wait, None, false, true, None)
                        .await?;
                    if !owned {
                        return Err(ReadinessError::Other(message));
                    }
                }
                ProducerWait::Wait(wait) => {
                    // A producer in this graph is settled by its probe or row
                    // poll; one outside it has only its row
                    if let Some(p) = self.graph.idx(&producer) {
                        self.readiness_of(p).await?;
                    } else {
                        self.poll_readiness_row(&producer, &wait, None, false, true, None)
                            .await?;
                    }
                }
                ProducerWait::None => {
                    if verbose() {
                        tracing::info!(
                            "Task \"{producer}\" declares no \"readyWhen\", so \"{id}\" runs once it has started."
                        );
                    }
                }
            }
        }
        Ok(())
    }

    /// A row absent from the start means no process this one can see owns
    /// the producer (`Ok(false)`), unless its owner was already seen. A row
    /// that disappears mid-wait means the producer exited.
    pub(super) async fn poll_readiness_row(
        &self,
        producer: &str,
        wait: &ReadyWait,
        aborted: Option<&Rc<Cell<bool>>>,
        owner_observed: bool,
        report_holds: bool,
        first_pass: Option<&RefCell<Option<tokio::sync::oneshot::Sender<()>>>>,
    ) -> Result<bool, ReadinessError> {
        let other = |e: anyhow::Error| ReadinessError::Other(format!("{e:#}"));
        let deadline = Instant::now() + wait.timeout;
        let mut last: Option<TaskReadiness> = None;
        loop {
            if aborted.is_some_and(|a| a.get()) {
                return Err(ReadinessError::not_ready(producer, "exited"));
            }
            if self.stop_requested() || self.state.borrow().bailed {
                return Err(ReadinessError::not_ready(producer, "was stopped"));
            }
            let status = self.row_readiness(producer).map_err(other)?;
            let Some(status) = status else {
                if last.is_some() || owner_observed {
                    return Err(ReadinessError::not_ready(producer, "exited"));
                }
                return Ok(false);
            };
            if Some(status) != last {
                last = Some(status);
                self.set_task_readiness(producer, status)
                    .await
                    .map_err(other)?;
            }
            match status {
                TaskReadiness::Ready => {
                    if let Some(url) = self.row_ready_url(producer).await {
                        self.continuous
                            .ready_urls
                            .borrow_mut()
                            .insert(producer.to_string(), url);
                    }
                    return Ok(true);
                }
                TaskReadiness::Failed => {
                    return Err(ReadinessError::ProducerFailed(format!(
                        "Task \"{producer}\" failed its readiness check in the process that started it."
                    )));
                }
                TaskReadiness::Pending => {}
            }
            if Instant::now() >= deadline {
                return Err(ReadinessError::Other(wait.timeout_message.clone()));
            }
            if report_holds {
                self.continuous
                    .log_readiness_holds(&[producer.to_string()])
                    .await
                    .map_err(other)?;
            }
            if let Some(tx) = first_pass.and_then(|f| f.borrow_mut().take()) {
                let _ = tx.send(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// A probe's verdict, reported by the host
    pub async fn readiness_verdict(
        self: &Rc<Self>,
        task: TaskIdx,
        verdict: ProbeVerdict,
    ) -> anyhow::Result<()> {
        let aborted = match self.continuous.readiness.borrow().get(&task) {
            Some(r) => r.aborted.get() || r.settled,
            None => true,
        };
        if aborted {
            return Ok(());
        }
        let id = self.id(task);
        match verdict {
            ProbeVerdict::Ready { url } => {
                if let Some(url) = &url {
                    self.continuous
                        .ready_urls
                        .borrow_mut()
                        .insert(id.clone(), url.clone());
                }
                self.record_readiness(task, TaskReadiness::Ready, url.as_deref())
                    .await?;
                self.settle_readiness(task, Ok(()));
            }
            ProbeVerdict::Failed { message, not_ready } => {
                self.record_readiness(task, TaskReadiness::Failed, None)
                    .await?;
                let e = if not_ready {
                    ReadinessError::NotReady(message)
                } else {
                    ReadinessError::Other(message)
                };
                self.fail_readiness(task, e).await?;
            }
        }
        Ok(())
    }

    /// A verdict against a producer something in this run waits for fails
    /// the producer, and the skip propagation covers the waiters
    pub(super) async fn fail_readiness(
        self: &Rc<Self>,
        task: TaskIdx,
        e: ReadinessError,
    ) -> anyhow::Result<()> {
        let id = self.id(task);
        let group_id = self
            .state
            .borrow()
            .continuous
            .running_continuous
            .get(&task)
            .map(|entry| entry.group_id);
        let fails_producer =
            !matches!(e, ReadinessError::NotReady(_)) && self.config.waited_producers.contains(&id);
        match group_id {
            Some(group_id) if fails_producer => {
                self.continuous
                    .print_readiness_message(&id, e.message())
                    .await?;
                self.continuous
                    .readiness_failure_reasons
                    .borrow_mut()
                    .insert(task, e.message().to_string());
                let this = Rc::clone(self);
                let message = e.message().to_string();
                let task_id = id.clone();
                let completion = self.shared(async move {
                    let _ = this
                        .complete(
                            &[TaskResult {
                                task_id,
                                status: TaskStatus::Failure,
                                code: 1,
                                terminal_output: Some(message),
                            }],
                            group_id,
                        )
                        .await;
                });
                self.continuous
                    .readiness_failures
                    .borrow_mut()
                    .insert(task, completion.clone());
                completion.await;
                self.continuous
                    .readiness_failures
                    .borrow_mut()
                    .remove(&task);
            }
            _ => {
                if verbose() {
                    tracing::error!("{}", e.message());
                }
            }
        }
        self.settle_readiness(task, Err(e));
        Ok(())
    }

    /// The producer is outside this graph, so no skip reaches the waiter
    pub(in crate::native::tasks::orchestrator) async fn skip_waiter(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
    ) -> anyhow::Result<()> {
        if !self.is_completed(task) {
            self.complete(
                &[TaskResult {
                    task_id: self.id(task),
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: None,
                }],
                group_id,
            )
            .await?;
        }
        Ok(())
    }

    pub(super) async fn record_readiness(
        &self,
        task: TaskIdx,
        status: TaskReadiness,
        url: Option<&str>,
    ) -> anyhow::Result<()> {
        let id = self.graph.id(task);
        self.set_task_readiness(id, status).await?;
        self.publish_readiness(id, status, url).await;
        Ok(())
    }

    /// Resolves once the producer is ready
    pub(super) async fn readiness_of(&self, task: TaskIdx) -> Result<(), ReadinessError> {
        if !self.continuous.readiness.borrow().contains_key(&task) {
            self.arm_readiness(task);
        }
        let mut rx = self.continuous.readiness.borrow()[&task]
            .verdict
            .subscribe();
        let verdict = rx
            .wait_for(Option::is_some)
            .await
            .map(|v| v.clone())
            .ok()
            .flatten();
        verdict.unwrap_or_else(|| {
            Err(ReadinessError::not_ready(
                self.graph.id(task),
                "was stopped",
            ))
        })
    }

    /// Replaces a state an earlier start settled, so a restart re-arms it.
    /// Returns its abort flag.
    pub(super) fn arm_readiness(&self, task: TaskIdx) -> Rc<Cell<bool>> {
        let mut readiness = self.continuous.readiness.borrow_mut();
        if let Some(r) = readiness.get(&task)
            && !r.settled
        {
            return Rc::clone(&r.aborted);
        }
        self.schedule
            .borrow_mut()
            .mark_readiness_pending(self.graph.id(task));
        let (verdict, _) = watch::channel(None);
        let aborted = Rc::new(Cell::new(false));
        readiness.insert(
            task,
            Readiness {
                settled: false,
                verdict,
                aborted: Rc::clone(&aborted),
                probe: None,
            },
        );
        aborted
    }

    /// Runs the probe until it settles or is cancelled. None starts once the
    /// readiness is aborted: a stop cancels only the probes it finds
    pub(super) fn spawn_probe(
        self: &Rc<Self>,
        task: TaskIdx,
        ready_when: NormalizedReadyWhen,
        handle: &Rc<SpawnedTask>,
    ) {
        if self.stop_requested() || self.state.borrow().cleanup.is_some() {
            return;
        }
        let token = CancellationToken::new();
        match self.continuous.readiness.borrow_mut().get_mut(&task) {
            Some(r) if !r.settled && !r.aborted.get() => r.probe = Some(token.clone()),
            _ => return,
        }
        // Before the run's first output
        let matched = match &ready_when.check {
            ReadyCheck::LogMatches(patterns) => Some(handle.watch_log(patterns.clone())),
            _ => None,
        };
        let handle = Rc::clone(handle);
        let this = Rc::clone(self);
        let run = self.shared(async move {
            let id = this.id(task);
            // As JS probes once `runTask` resolves, so its clock skips the start
            tokio::select! {
                biased;
                () = token.cancelled() => return,
                () = handle.wait_started() => {}
            }
            // As `startReadinessProbe`: a restart drops the last verdict's label
            let pending = this.set_task_readiness(&id, TaskReadiness::Pending).await;
            let verdict = match pending {
                Ok(()) => {
                    this.continuous
                        .probe(&id, &ready_when, matched, &token)
                        .await
                }
                Err(e) => ProbeVerdict::Failed {
                    message: format!("{e:#}"),
                    not_ready: false,
                },
            };
            if token.is_cancelled() {
                return;
            }
            if let Err(e) = this.readiness_verdict(task, verdict).await {
                tracing::debug!("Failed to report the readiness of {id}: {e:#}");
            }
        });
        self.continuous.probe_runs.borrow_mut().push(run);
    }

    pub(super) fn settle_readiness(&self, task: TaskIdx, verdict: Result<(), ReadinessError>) {
        let ready = verdict.is_ok();
        {
            let mut readiness = self.continuous.readiness.borrow_mut();
            let Some(r) = readiness.get_mut(&task) else {
                return;
            };
            if r.settled {
                return;
            }
            r.settled = true;
            r.verdict.send_replace(Some(verdict));
        }
        self.state.borrow_mut().readiness_settled = true;
        let id = self.graph.id(task);
        if ready {
            self.schedule.borrow_mut().mark_ready(id);
        } else {
            self.schedule.borrow_mut().mark_readiness_failed(id);
        }
        self.release_threads();
    }

    pub(in crate::native::tasks::orchestrator) fn abort_readiness(
        &self,
        task: TaskIdx,
        reason: &str,
    ) {
        let Some(flag) = self
            .continuous
            .readiness
            .borrow()
            .get(&task)
            .map(|r| Rc::clone(&r.aborted))
        else {
            return;
        };
        flag.set(true);
        self.settle_readiness(
            task,
            Err(ReadinessError::not_ready(self.graph.id(task), reason)),
        );
        self.continuous.cancel_probe(task);
    }

    pub(in crate::native::tasks::orchestrator) fn abort_all_readiness(&self) {
        let tasks: Vec<TaskIdx> = self.continuous.readiness.borrow().keys().copied().collect();
        for task in tasks {
            self.abort_readiness(task, "was stopped");
        }
    }

    /// `failTaskBeforeStart`
    pub(in crate::native::tasks::orchestrator) async fn fail_task_before_start(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        message: &str,
        do_not_skip_cache: bool,
    ) -> anyhow::Result<StartOutcome> {
        self.abort_readiness(task, "failed");
        // Already skipped by a failed dependency's propagation
        if !self.is_completed(task) {
            // Life cycles pair endTasks with startTasks
            self.pre_run_steps(&[task], group_id).await?;
            self.handle_discrete_worker_failure(do_not_skip_cache, task, group_id, message)
                .await?;
        }
        Ok(StartOutcome::Noop(message.to_string()))
    }
}

impl ContinuousTasks {
    /// A waiter learns the url of the one ready producer that reported it
    pub(in crate::native::tasks::orchestrator) fn ready_url_env(
        &self,
        producers: Option<&Vec<String>>,
    ) -> HashMap<String, String> {
        let ready_urls = self.ready_urls.borrow();
        let urls: Vec<&String> = producers
            .into_iter()
            .flatten()
            .filter_map(|p| ready_urls.get(p))
            .collect();
        match urls.as_slice() {
            [url] => HashMap::from([("NX_READY_URL".to_string(), (*url).clone())]),
            _ => HashMap::new(),
        }
    }

    /// Why `task` failed its check, if it did
    pub(super) fn readiness_failure_reason(&self, task: TaskIdx) -> Option<String> {
        self.readiness_failure_reasons.borrow().get(&task).cloned()
    }

    /// `Waiting for "{producer}" to be ready...`, once per producer
    pub(in crate::native::tasks::orchestrator) async fn log_readiness_holds(
        &self,
        producer_ids: &[String],
    ) -> anyhow::Result<()> {
        if self.config.tui_enabled || !self.config.prints_task_output {
            return Ok(());
        }
        for id in producer_ids {
            if self.waiting_logged.borrow_mut().insert(id.clone()) {
                tracing::info!("Waiting for \"{id}\" to be ready...");
            }
        }
        Ok(())
    }

    pub(super) async fn warn_unchecked_readiness(
        &self,
        id: &str,
        reason: &str,
    ) -> anyhow::Result<()> {
        let message = format!(
            "{reason} Nothing in this run waits for it to be ready, so it runs without a readiness check."
        );
        self.print_readiness_message(id, &message).await
    }

    /// In the task's pane under the TUI, otherwise on stderr
    pub(in crate::native::tasks::orchestrator) async fn print_readiness_message(
        &self,
        id: &str,
        message: &str,
    ) -> anyhow::Result<()> {
        if !self.config.tui_enabled {
            tracing::error!("{message}");
            return Ok(());
        }
        // A run with no `AppLifeCycle` has no pane, here or in JS
        if let Some(tui) = &self.config.tui {
            tui.append_plain_task_output(id.to_string(), format!("\r\n{message}\r\n"));
        }
        Ok(())
    }

    pub(super) async fn readiness_failure_settled(&self, task: TaskIdx) {
        let failure = self.readiness_failures.borrow().get(&task).cloned();
        if let Some(failure) = failure {
            failure.await;
        }
    }

    /// The probe of a server, and the env its server needs
    pub(super) fn rust_probe(
        &self,
        id: &str,
        ready_when: NormalizedReadyWhen,
    ) -> Result<RustProbe, String> {
        let env = match &ready_when.check {
            ReadyCheck::Signal => self.ready_signal_env(id)?,
            ReadyCheck::LogMatches(_)
            | ReadyCheck::Url(_)
            | ReadyCheck::Port { .. }
            | ReadyCheck::Command { .. } => HashMap::new(),
        };
        Ok(RustProbe { ready_when, env })
    }

    /// `waitForReadiness`; `matched` settles once a log check's output matches
    pub(super) async fn probe(
        &self,
        id: &str,
        ready_when: &NormalizedReadyWhen,
        matched: Option<oneshot::Receiver<()>>,
        token: &CancellationToken,
    ) -> ProbeVerdict {
        let failed = |message: String| ProbeVerdict::Failed {
            message,
            not_ready: false,
        };
        let timeout = Duration::from_millis(ready_when.timeout_ms.into());
        if let ReadyCheck::LogMatches(_) = ready_when.check {
            // Dropped unmatched with its run, whose exit settles the check
            let matched = async {
                let matched = match matched {
                    Some(matched) => matched.await.is_ok(),
                    None => false,
                };
                if !matched {
                    std::future::pending::<()>().await;
                }
            };
            return tokio::select! {
                biased;
                matched = tokio::time::timeout(timeout, matched) => match matched {
                    Ok(()) => ProbeVerdict::Ready { url: None },
                    Err(_) => failed(ready_when.timeout_message(id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        if let ReadyCheck::Signal = ready_when.check {
            let Some(signal) = self.subscribe_ready_signal(id) else {
                return failed(ready_when.timeout_message(id));
            };
            return tokio::select! {
                signal = tokio::time::timeout(timeout, signal) => match signal {
                    Ok(Ok(signal)) => ProbeVerdict::Ready { url: signal.url },
                    _ => failed(ready_when.timeout_message(id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        let Some(config) = ready_when.to_probe_config() else {
            return failed(ready_when.timeout_message(id));
        };
        let env = &self.config.process_env.0;
        let probe = match ReadinessProbe::with_env(
            config,
            self.config.workspace_root.to_string_lossy().into(),
            |name| env.get(name).map(OsString::from),
        ) {
            Ok(probe) => probe,
            // As napi formats the error it throws to JS
            Err(e) => return failed(format!("{e:?}")),
        };
        let waited = probe.wait();
        tokio::pin!(waited);
        // A command probe kills its process tree only when cancelled
        let ready = tokio::select! {
            ready = &mut waited => ready,
            _ = token.cancelled() => {
                probe.cancel();
                waited.await
            }
        };
        match ready {
            Ok(true) => ProbeVerdict::Ready { url: None },
            Ok(false) => failed(ready_when.timeout_message(id)),
            Err(e) => failed(format!("{e:?}")),
        }
    }

    pub(super) fn abort_readiness_probe(&self, task: TaskIdx) {
        let flag = self
            .readiness
            .borrow()
            .get(&task)
            .map(|r| Rc::clone(&r.aborted));
        if let Some(flag) = flag {
            flag.set(true);
            self.cancel_probe(task);
        }
    }

    pub(super) fn cancel_probe(&self, task: TaskIdx) {
        let probe = self
            .readiness
            .borrow()
            .get(&task)
            .and_then(|r| r.probe.clone());
        if let Some(probe) = probe {
            probe.cancel();
        }
    }

    pub(super) fn ready_signal_env(&self, id: &str) -> Result<HashMap<String, String>, String> {
        let path = match &self.config.ready_signal_socket {
            Some(Ok(path)) => path.clone(),
            Some(Err(e)) => return Err(e.clone()),
            None => {
                return Err(cannot_run_message(
                    id,
                    "Nx gave this run no socket for ready signals",
                ));
            }
        };
        let server = Rc::clone(self.ready_signal.borrow_mut().get_or_insert_with(|| {
            let max_message_size = command_planning::read_env(
                &self.config.process_env.0,
                "NX_MAX_MESSAGE_SIZE",
                cfg!(windows),
            )
            .ok()
            .flatten();
            Rc::new(ReadySignalServer::new(
                path.clone(),
                max_message_size.map(String::as_str),
            ))
        }));
        server
            .env(id)
            .map(HashMap::from_iter)
            .map_err(|e| format!("listen {path}: {e}"))
    }

    pub(super) fn subscribe_ready_signal(
        &self,
        id: &str,
    ) -> Option<tokio::sync::oneshot::Receiver<ReadySignal>> {
        Some(self.ready_signal.borrow().as_ref()?.subscribe(id))
    }

    /// Waits for the probes, which `abort_all_readiness` cancelled, then
    /// closes the ready-signal server
    pub(in crate::native::tasks::orchestrator) async fn stop_readiness_probes(&self) {
        let runs = std::mem::take(&mut *self.probe_runs.borrow_mut());
        futures::future::join_all(runs).await;
        let server = self.ready_signal.borrow_mut().take();
        if let Some(server) = server {
            server.close();
        }
    }
}
