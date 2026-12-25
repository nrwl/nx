//! The grace period before a worker no session needs is shut down.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::runtime::Handle;
use tokio::task::AbortHandle;

use super::worker::lock;

#[derive(Default)]
pub(super) struct ShutdownTimer {
    /// Bound when the plugin loads. The timer does not keep Node running: a
    /// worker exits on its own once this process closes its socket.
    runtime: OnceLock<Handle>,
    scheduled: Mutex<Option<(u64, AbortHandle)>>,
    next_id: AtomicU64,
}

impl ShutdownTimer {
    pub fn bind(&self, runtime: Handle) {
        let _ = self.runtime.set(runtime);
    }

    /// Replaces any scheduled shutdown with `fire`, run after `grace`. `fire`
    /// gets its id to check with `is_due`. False when no runtime is bound.
    pub fn schedule<F>(&self, grace: Duration, fire: impl FnOnce(u64) -> F) -> bool
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let Some(runtime) = self.runtime.get() else {
            return false;
        };
        let mut scheduled = lock(&self.scheduled);
        if let Some((_, task)) = scheduled.take() {
            task.abort();
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let fire = fire(id);
        let task = runtime.spawn(async move {
            tokio::time::sleep(grace).await;
            fire.await;
        });
        *scheduled = Some((id, task.abort_handle()));
        true
    }

    /// Whether `id` is still the scheduled shutdown, which it then clears.
    pub fn is_due(&self, id: u64) -> bool {
        let mut scheduled = lock(&self.scheduled);
        let due = matches!(*scheduled, Some((current, _)) if current == id);
        if due {
            *scheduled = None;
        }
        due
    }

    pub fn cancel(&self) {
        if let Some((_, task)) = lock(&self.scheduled).take() {
            task.abort();
        }
    }
}
