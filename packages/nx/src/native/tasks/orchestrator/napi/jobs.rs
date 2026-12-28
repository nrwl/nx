//! The JS thread's calls into the orchestrator thread, each as a job

use super::*;

pub(in crate::native::tasks::orchestrator) type Job =
    Box<dyn FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, ()> + Send>;

/// The orchestrator thread's work: each job, then, once `dispose()` drops the
/// sender, the shared tasks it still watches and the children it still reads
pub(in crate::native::tasks::orchestrator) async fn serve_jobs(
    orchestrator: Rc<Orchestrator>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
) {
    while let Some(job) = jobs.recv().await {
        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
    }
    orchestrator.shared_tasks_ended().await;
    orchestrator.launcher.readers_ended().await;
}

/// Queues the job now, on the JS thread, so jobs run in the order JS calls
/// them. `then` gets its result on the JS thread, and makes the promise's.
pub(super) fn queue_job<'env, T: Send + 'static, V: ToNapiValue>(
    jobs: Option<&mpsc::UnboundedSender<Job>>,
    env: &'env Env,
    f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
    then: impl FnOnce(&'env Env, anyhow::Result<T>) -> Result<V> + 'static,
) -> Result<PromiseRaw<'env, V>> {
    let (tx, rx) = oneshot::channel();
    let job: Job = Box::new(move |o| {
        async move {
            // Its own task, so a panic rejects the call rather than leaving it pending
            let result = tokio::task::spawn_local(f(Rc::clone(&o)))
                .await
                .unwrap_or_else(|e| {
                    let message = match e.try_into_panic() {
                        Ok(payload) => super::super::panic_message(&*payload),
                        Err(e) => e.to_string(),
                    };
                    let message = o.background.job_panicked(message);
                    Err(anyhow::anyhow!("The task orchestrator panicked: {message}"))
                });
            let _ = tx.send(result);
        }
        .boxed_local()
    });
    // Rejects rather than throws, so `.catch()` on the call sees it
    let sent = match jobs {
        None => Err(anyhow::anyhow!("The task orchestrator was disposed")),
        Some(jobs) => jobs
            .send(job)
            .map_err(|_| anyhow::anyhow!("The task orchestrator has stopped")),
    };
    env.spawn_future_with_callback(
        async move {
            Ok(match sent {
                Err(e) => Err(e),
                Ok(()) => rx
                    .await
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("The task orchestrator has stopped"))),
            })
        },
        then,
    )
}

/// The error a failed job rejects with
pub(super) fn rejection(env: &Env, e: anyhow::Error) -> Error {
    match e.downcast::<DaemonClientError>() {
        // As the daemon client's own calls reject, for JS to rebuild its error
        Ok(daemon) => daemon_rejection(env, daemon),
        Err(e) => Error::from_reason(format!("{:#}", e)),
    }
}

/// For calls JS makes synchronously. Only for jobs that never call the
/// host: the JS thread is blocked until the job finishes.
pub(super) fn queue_job_blocking<T: Send + 'static>(
    jobs: Option<&mpsc::UnboundedSender<Job>>,
    f: impl FnOnce(Rc<Orchestrator>) -> T + Send + 'static,
) -> Result<T> {
    let (tx, rx) = oneshot::channel();
    let job: Job = Box::new(move |o| {
        let _ = tx.send(f(o));
        async {}.boxed_local()
    });
    jobs.ok_or_else(|| Error::from_reason("The task orchestrator was disposed"))?
        .send(job)
        .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?;
    rx.blocking_recv()
        .map_err(|_| Error::from_reason("The task orchestrator has stopped"))
}
