//! Background jobs: work on the orchestrator thread that runs whether or not
//! anything awaits it, like a promise. A panic in one is never lost.

use futures::FutureExt;
use futures::future::{LocalBoxFuture, Shared};
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use tokio::sync::Notify;
use tokio::task::{JoinError, JoinSet};

pub(super) const AWAITED_PANIC: &str = "a task it awaited panicked";

pub(crate) fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

pub(crate) struct BackgroundJobs {
    this: Weak<Self>,
    /// Every job `spawn` started, which `watch` drains
    jobs: RefCell<JoinSet<()>>,
    /// Wakes `watch` when the set gains a job
    spawned: Rc<Notify>,
    watching: Cell<bool>,
    /// The first panic among the jobs
    panic: RefCell<Option<String>>,
    on_panic: Box<dyn Fn()>,
}

impl BackgroundJobs {
    pub(super) fn new(on_panic: impl Fn() + 'static) -> Rc<Self> {
        Rc::new_cyclic(|this| Self {
            this: this.clone(),
            jobs: RefCell::default(),
            spawned: Rc::default(),
            watching: Cell::new(false),
            panic: RefCell::default(),
            on_panic: Box::new(on_panic),
        })
    }

    /// Runs `f` whether or not anything awaits it. A panic calls `on_panic`
    /// and is kept for `panic()`.
    pub(crate) fn spawn<T: 'static>(
        &self,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> tokio::sync::oneshot::Receiver<T> {
        if !self.watching.replace(true) {
            tokio::task::spawn_local(Self::watch(self.this.clone(), Rc::clone(&self.spawned)));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        // Boxed, so tokio's task code is compiled once and not per future
        let job = async move {
            let _ = tx.send(f.await);
        }
        .boxed_local();
        self.jobs.borrow_mut().spawn_local(job);
        self.spawned.notify_one();
        rx
    }

    /// `spawn`, for a part that holds no orchestrator
    pub(super) fn spawner(&self) -> super::launcher::Spawn {
        let this = self.this.clone();
        Box::new(move |job| {
            if let Some(this) = this.upgrade() {
                drop(this.spawn(job));
            }
        })
    }

    /// `spawn`, awaitable many times. Awaiters panic too, after the job,
    /// so `run()` sees the job's own message first.
    pub(super) fn shared<T: Clone + 'static>(
        &self,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> Shared<LocalBoxFuture<'static, T>> {
        let rx = self.spawn(f);
        async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) }
            .boxed_local()
            .shared()
    }

    /// Reaps jobs, in or out of a run. The set yields jobs in the order they
    /// end. Weak, so it ends with the jobs.
    async fn watch(this: Weak<Self>, spawned: Rc<Notify>) {
        loop {
            let ended = std::future::poll_fn(|cx| match this.upgrade() {
                None => std::task::Poll::Ready(None),
                Some(j) => {
                    let ended = j.jobs.borrow_mut().poll_join_next(cx);
                    ended.map(Some)
                }
            })
            .await;
            match ended {
                None => return,
                Some(Some(ended)) => match this.upgrade() {
                    Some(j) => j.reaped(ended),
                    None => return,
                },
                Some(None) => spawned.notified().await,
            }
        }
    }

    /// Reaps the jobs that already ended
    pub(super) fn reap(&self) {
        while let Some(ended) = self.jobs.borrow_mut().try_join_next() {
            self.reaped(ended);
        }
    }

    fn reaped(&self, ended: Result<(), JoinError>) {
        if let Err(e) = ended
            && e.is_panic()
        {
            let message = panic_message(&*e.into_panic());
            self.panic.borrow_mut().get_or_insert(message);
            (self.on_panic)();
        }
    }

    /// A panic in a job JS awaits. An awaiter's message gives way to the
    /// spawned job's, and is not recorded, so `run()` still sees the job's.
    pub(crate) fn job_panicked(&self, message: String) -> String {
        self.reap();
        (self.on_panic)();
        if message == AWAITED_PANIC {
            return self.panic().unwrap_or(message);
        }
        self.panic.borrow_mut().get_or_insert(message.clone());
        message
    }

    /// The first panic among the jobs
    pub(crate) fn panic(&self) -> Option<String> {
        self.panic.borrow().clone()
    }
}
