//! Readiness of continuous tasks: their probes, their verdicts, and the waits
//! on the producers a task needs ready

use std::time::Duration;

use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use super::continuous::verbose;
use super::launcher::RunningTask;
use super::launcher::readiness::ready_when::{NormalizedReadyWhen, ReadyCheck};
use super::runs::Readiness;
use super::*;
use std::rc::Weak;

type OnChange = Box<dyn Fn(&str, TaskReadiness)>;

/// What the tracker reads of the run's options
pub(super) struct ReadinessConfig {
    pub tui_enabled: bool,
    pub prints_task_output: bool,
    pub tui: Option<crate::native::tui::lifecycle::AppLifeCycle>,
    pub ready_producers: HashMap<String, Vec<String>>,
}

/// Owns readiness: arms and settles each task's check, runs its probe and
/// waits on producers. Holds no orchestrator, as the launcher does not.
pub(super) struct ReadinessTracker {
    this: Weak<Self>,
    config: ReadinessConfig,
    graph: Arc<IndexedTaskGraph>,
    runs: Rc<TaskRuns>,
    running_tasks: Option<Rc<dyn RunningTasksTable>>,
    life_cycles: Rc<CompositeLifeCycle>,
    launcher: Rc<TaskLauncher>,
    background: Rc<BackgroundJobs>,
    /// Tells the schedule of each change; a verdict also wakes the loop
    on_change: OnChange,
    /// Whether the run is stopping, which ends a row poll
    stopping: Box<dyn Fn() -> bool>,
    /// The probes this thread runs, which a stop waits for
    probe_runs: RefCell<Vec<SharedUnit>>,
    /// Producers whose hold was logged; each is logged once
    waiting_logged: RefCell<HashSet<String>>,
    pub(super) ready_urls: RefCell<HashMap<String, String>>,
    /// A verdict settled since the coordinator last rescheduled
    settled: Cell<bool>,
    /// Producers outside this graph whose row a job polls for every waiter
    outside_watched: RefCell<HashSet<String>>,
    outside_verdicts: RefCell<HashMap<String, Result<(), ReadinessError>>>,
    /// Set by `abort_all`, so a cleanup does not wait out their timeouts
    outside_aborted: Rc<Cell<bool>>,
}

impl ReadinessTracker {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        config: ReadinessConfig,
        graph: Arc<IndexedTaskGraph>,
        runs: Rc<TaskRuns>,
        running_tasks: Option<Rc<dyn RunningTasksTable>>,
        life_cycles: Rc<CompositeLifeCycle>,
        launcher: Rc<TaskLauncher>,
        background: Rc<BackgroundJobs>,
        on_change: impl Fn(&str, TaskReadiness) + 'static,
        stopping: impl Fn() -> bool + 'static,
    ) -> Rc<Self> {
        Rc::new_cyclic(|this| Self {
            this: this.clone(),
            config,
            graph,
            runs,
            running_tasks,
            life_cycles,
            launcher,
            background,
            on_change: Box::new(on_change),
            stopping: Box::new(stopping),
            probe_runs: RefCell::default(),
            waiting_logged: RefCell::default(),
            ready_urls: RefCell::default(),
            settled: Cell::new(false),
            outside_watched: RefCell::default(),
            outside_verdicts: RefCell::default(),
            outside_aborted: Rc::default(),
        })
    }

    pub(super) fn settled(&self) -> bool {
        self.settled.get()
    }

    pub(super) fn take_settled(&self) -> bool {
        self.settled.replace(false)
    }

    /// `waitForReadyDependencies`
    pub(super) async fn wait_for_producers(&self, task: TaskIdx) -> Result<(), ReadinessError> {
        let id = self.graph.id(task);
        let producers = self
            .config
            .ready_producers
            .get(id)
            .cloned()
            .unwrap_or_default();
        for producer in producers {
            let watched = self.outside_verdicts.borrow().get(&producer).cloned();
            if let Some(verdict) = watched {
                verdict?;
                continue;
            }
            match self.launcher.producer_wait(&producer).await {
                ProducerWait::Invalid {
                    message,
                    invalid_ready_when,
                    elsewhere_wait,
                } => {
                    // An owner elsewhere runs it unchecked and marks its row
                    // failed, or drops the row; without a row nothing settles it
                    if !invalid_ready_when || self.graph.idx(&producer).is_some() {
                        return Err(ReadinessError::Other(message));
                    }
                    let owned = self
                        .poll_elsewhere(&producer, &elsewhere_wait, None, false, true)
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
                        self.poll_elsewhere(&producer, &wait, None, false, true)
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

    /// Polls the row of a producer outside this graph in a job, once for
    /// every task the schedule holds on it, then settles the hold
    pub(super) fn watch_outside(&self, producer: &str) {
        if !self
            .outside_watched
            .borrow_mut()
            .insert(producer.to_string())
        {
            return;
        }
        let Some(this) = self.this.upgrade() else {
            return;
        };
        let producer = producer.to_string();
        let run = self.background.shared(async move {
            let verdict = this.poll_outside(&producer).await;
            let ready = verdict.is_ok();
            this.outside_verdicts
                .borrow_mut()
                .insert(producer.clone(), verdict);
            this.settled.set(true);
            let status = if ready {
                TaskReadiness::Ready
            } else {
                TaskReadiness::Failed
            };
            (this.on_change)(&producer, status);
        });
        self.probe_runs.borrow_mut().push(run);
    }

    /// What `wait_for_producers` waits for on a producer outside this graph
    async fn poll_outside(&self, producer: &str) -> Result<(), ReadinessError> {
        match self.launcher.producer_wait(producer).await {
            ProducerWait::Invalid {
                message,
                invalid_ready_when,
                elsewhere_wait,
            } => {
                if !invalid_ready_when
                    || !self
                        .poll_elsewhere(
                            producer,
                            &elsewhere_wait,
                            Some(&self.outside_aborted),
                            false,
                            true,
                        )
                        .await?
                {
                    return Err(ReadinessError::Other(message));
                }
                Ok(())
            }
            ProducerWait::Wait(wait) => self
                .poll_elsewhere(producer, &wait, Some(&self.outside_aborted), false, true)
                .await
                .map(|_| ()),
            ProducerWait::None => Ok(()),
        }
    }

    /// A row absent from the start means no process this one can see owns
    /// the producer (`Ok(false)`), unless its owner was already seen. A row
    /// that disappears mid-wait means the producer exited.
    pub(super) async fn poll_elsewhere(
        &self,
        producer: &str,
        wait: &ReadyWait,
        aborted: Option<&Rc<Cell<bool>>>,
        owner_observed: bool,
        report_holds: bool,
    ) -> Result<bool, ReadinessError> {
        let other = |e: anyhow::Error| ReadinessError::Other(format!("{e:#}"));
        let deadline = Instant::now() + wait.timeout;
        let mut last: Option<TaskReadiness> = None;
        loop {
            if aborted.is_some_and(|a| a.get()) {
                return Err(ReadinessError::not_ready(producer, "exited"));
            }
            if (self.stopping)() {
                return Err(ReadinessError::not_ready(producer, "was stopped"));
            }
            let status = self.readiness_elsewhere(producer).map_err(other)?;
            let Some(status) = status else {
                if last.is_some() || owner_observed {
                    return Err(ReadinessError::not_ready(producer, "exited"));
                }
                return Ok(false);
            };
            if Some(status) != last {
                last = Some(status);
                self.life_cycles.set_task_readiness(producer, status).await;
            }
            match status {
                TaskReadiness::Ready => {
                    if let Some(url) = self.ready_url_elsewhere(producer).await {
                        self.ready_urls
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
                self.log_holds(&[producer.to_string()])
                    .await
                    .map_err(other)?;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Whether the verdict should be dropped: the check was aborted, already
    /// settled, or never armed
    pub(super) fn is_closed(&self, task: TaskIdx) -> bool {
        self.runs.read(task, |r| match &r.readiness {
            Some(r) => r.aborted.get() || r.settled,
            None => true,
        })
    }

    pub(super) async fn record(
        &self,
        task: TaskIdx,
        status: TaskReadiness,
        url: Option<&str>,
    ) -> anyhow::Result<()> {
        let id = self.graph.id(task);
        self.life_cycles.set_task_readiness(id, status).await;
        self.publish(id, status, url).await;
        Ok(())
    }

    /// Resolves once the producer is ready
    pub(super) async fn readiness_of(&self, task: TaskIdx) -> Result<(), ReadinessError> {
        if self.runs.read(task, |r| r.readiness.is_none()) {
            self.arm(task);
        }
        let mut rx = self.runs.read(task, |r| {
            r.readiness
                .as_ref()
                .expect("armed above")
                .verdict
                .subscribe()
        });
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
    pub(super) fn arm(&self, task: TaskIdx) -> Rc<Cell<bool>> {
        let armed = self.runs.read(task, |r| {
            r.readiness
                .as_ref()
                .filter(|r| !r.settled)
                .map(|r| Rc::clone(&r.aborted))
        });
        if let Some(aborted) = armed {
            return aborted;
        }
        (self.on_change)(self.graph.id(task), TaskReadiness::Pending);
        let (verdict, _) = watch::channel(None);
        let aborted = Rc::new(Cell::new(false));
        self.runs.write(task, |r| {
            r.readiness = Some(Readiness {
                settled: false,
                verdict,
                aborted: Rc::clone(&aborted),
                probe: None,
            });
        });
        aborted
    }

    /// Runs the probe until it settles or is cancelled, then hands its
    /// verdict on. None starts once the readiness is aborted: a stop cancels
    /// only the probes it finds
    pub(super) fn spawn_probe(
        &self,
        task: TaskIdx,
        ready_when: NormalizedReadyWhen,
        handle: &Rc<RunningTask>,
        on_verdict: impl FnOnce(ProbeVerdict) -> LocalBoxFuture<'static, ()> + 'static,
    ) {
        let token = CancellationToken::new();
        let armed = self.runs.write(task, |r| match &mut r.readiness {
            Some(r) if !r.settled && !r.aborted.get() => {
                r.probe = Some(token.clone());
                true
            }
            _ => false,
        });
        if !armed {
            return;
        }
        // Before the run's first output
        let matched = match &ready_when.check {
            ReadyCheck::LogMatches(patterns) => Some(handle.watch_log(patterns.clone())),
            _ => None,
        };
        let handle = Rc::clone(handle);
        let id = self.graph.id(task).to_string();
        let life_cycles = Rc::clone(&self.life_cycles);
        let launcher = Rc::clone(&self.launcher);
        let run = self.background.shared(async move {
            // As JS probes once `runTask` resolves, so its clock skips the start
            tokio::select! {
                biased;
                () = token.cancelled() => return,
                () = handle.wait_started() => {}
            }
            // As `startReadinessProbe`: a restart drops the last verdict's label
            life_cycles
                .set_task_readiness(&id, TaskReadiness::Pending)
                .await;
            let verdict = launcher.probe(&id, &ready_when, matched, &token).await;
            if token.is_cancelled() {
                return;
            }
            on_verdict(verdict).await;
        });
        self.probe_runs.borrow_mut().push(run);
    }

    pub(super) fn settle(&self, task: TaskIdx, verdict: Result<(), ReadinessError>) {
        let ready = verdict.is_ok();
        let settled = self.runs.write(task, |r| match &mut r.readiness {
            Some(r) if !r.settled => {
                r.settled = true;
                r.verdict.send_replace(Some(verdict));
                true
            }
            _ => false,
        });
        if !settled {
            return;
        }
        self.settled.set(true);
        let status = if ready {
            TaskReadiness::Ready
        } else {
            TaskReadiness::Failed
        };
        (self.on_change)(self.graph.id(task), status);
    }

    pub(super) fn abort(&self, task: TaskIdx, reason: &str) {
        let Some(flag) = self.runs.read(task, |r| {
            r.readiness.as_ref().map(|r| Rc::clone(&r.aborted))
        }) else {
            return;
        };
        flag.set(true);
        self.settle(
            task,
            Err(ReadinessError::not_ready(self.graph.id(task), reason)),
        );
        self.cancel_probe(task);
    }

    pub(super) fn abort_all(&self) {
        self.outside_aborted.set(true);
        let armed = self.runs.each(|_, r| r.readiness.as_ref().map(|_| ()));
        for (task, ()) in armed {
            self.abort(task, "was stopped");
        }
    }

    /// A waiter learns the url of the one ready producer that reported it
    pub(super) fn ready_url_env(&self, task: TaskIdx) -> HashMap<String, String> {
        let producers = self.config.ready_producers.get(self.graph.id(task));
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
    pub(super) fn failure_reason(&self, task: TaskIdx) -> Option<String> {
        self.runs.read(task, |r| r.readiness_failure.clone())
    }

    /// `Waiting for "{producer}" to be ready...`, once per producer
    pub(super) async fn log_holds(&self, producer_ids: &[String]) -> anyhow::Result<()> {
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

    pub(super) async fn warn_unchecked(&self, id: &str, reason: &str) -> anyhow::Result<()> {
        let message = format!(
            "{reason} Nothing in this run waits for it to be ready, so it runs without a readiness check."
        );
        self.print_message(id, &message).await
    }

    /// In the task's pane under the TUI, otherwise on stderr
    pub(super) async fn print_message(&self, id: &str, message: &str) -> anyhow::Result<()> {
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

    pub(super) async fn failure_settled(&self, task: TaskIdx) {
        self.runs
            .wait_until(task, |r| r.readiness_failing == 0)
            .await;
    }

    pub(super) fn abort_probe(&self, task: TaskIdx) {
        let flag = self.runs.read(task, |r| {
            r.readiness.as_ref().map(|r| Rc::clone(&r.aborted))
        });
        if let Some(flag) = flag {
            flag.set(true);
            self.cancel_probe(task);
        }
    }

    fn cancel_probe(&self, task: TaskIdx) {
        let probe = self
            .runs
            .read(task, |r| r.readiness.as_ref().and_then(|r| r.probe.clone()));
        if let Some(probe) = probe {
            probe.cancel();
        }
    }

    /// Waits for the probes, which `abort_all` cancelled, then closes the
    /// ready-signal server
    pub(super) async fn stop_probes(&self) {
        let runs = std::mem::take(&mut *self.probe_runs.borrow_mut());
        futures::future::join_all(runs).await;
        self.launcher.close_ready_signal();
    }

    // region running tasks, untouched without a service

    pub(super) fn readiness_elsewhere(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        self.running_tasks
            .as_ref()
            .map_or(Ok(None), |running_tasks| running_tasks.readiness(id))
    }

    /// Only other processes read the row, so a failed write must not fail this one
    pub(super) async fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) {
        let Some(Err(e)) = self
            .running_tasks
            .as_ref()
            .map(|running_tasks| running_tasks.publish(id, status, url))
        else {
            return;
        };
        tracing::debug!("Failed to record readiness of \"{id}\": {e:#}");
    }

    pub(super) async fn ready_url_elsewhere(&self, id: &str) -> Option<String> {
        match self.running_tasks.as_ref()?.ready_url(id) {
            Ok(url) => url,
            Err(e) => {
                tracing::debug!("Failed to read the url of \"{id}\": {e:#}");
                None
            }
        }
    }

    // endregion
}
