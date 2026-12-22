//! The JS thread's calls into the orchestrator thread, each as a job

use std::rc::Rc;

use futures::FutureExt;
use futures::future::{BoxFuture, LocalBoxFuture};
use tokio::sync::{mpsc, oneshot};

use super::{Orchestrator, panic_message};

pub type Job = Box<dyn FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, ()> + Send>;

/// A queued job's result, which any thread may await
pub type Queued<T> = BoxFuture<'static, anyhow::Result<T>>;

/// The orchestrator thread's work: each job, then, once `dispose()` drops the
/// sender, the shared tasks it still watches and the children it still reads
pub(super) async fn serve_jobs(
    orchestrator: Rc<Orchestrator>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
) {
    while let Some(job) = jobs.recv().await {
        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
    }
    orchestrator.shared_tasks_ended().await;
    orchestrator.launcher.readers_ended().await;
}

/// Queues the job now, so jobs run in the order their caller makes them; the
/// future resolves with its result
pub(super) fn queue_job<T: Send + 'static>(
    jobs: Option<&mpsc::UnboundedSender<Job>>,
    f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
) -> Queued<T> {
    let (tx, rx) = oneshot::channel();
    let job: Job = Box::new(move |o| {
        async move {
            // Its own task, so a panic rejects the call rather than leaving it pending
            let result = tokio::task::spawn_local(f(Rc::clone(&o)))
                .await
                .unwrap_or_else(|e| {
                    let message = match e.try_into_panic() {
                        Ok(payload) => panic_message(&*payload),
                        Err(e) => e.to_string(),
                    };
                    let message = o.background.job_panicked(message);
                    Err(anyhow::anyhow!("The task orchestrator panicked: {message}"))
                });
            let _ = tx.send(result);
        }
        .boxed_local()
    });
    let sent = match jobs {
        None => Err(anyhow::anyhow!("The task orchestrator was disposed")),
        Some(jobs) => jobs
            .send(job)
            .map_err(|_| anyhow::anyhow!("The task orchestrator has stopped")),
    };
    async move {
        sent?;
        rx.await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("The task orchestrator has stopped")))
    }
    .boxed()
}

/// Blocks the caller until the job finishes, so only for jobs that never call
/// the host
pub(super) fn queue_job_blocking<T: Send + 'static>(
    jobs: Option<&mpsc::UnboundedSender<Job>>,
    f: impl FnOnce(Rc<Orchestrator>) -> T + Send + 'static,
) -> anyhow::Result<T> {
    let (tx, rx) = oneshot::channel();
    let job: Job = Box::new(move |o| {
        let _ = tx.send(f(o));
        async {}.boxed_local()
    });
    jobs.ok_or_else(|| anyhow::anyhow!("The task orchestrator was disposed"))?
        .send(job)
        .map_err(|_| anyhow::anyhow!("The task orchestrator has stopped"))?;
    rx.blocking_recv()
        .map_err(|_| anyhow::anyhow!("The task orchestrator has stopped"))
}
