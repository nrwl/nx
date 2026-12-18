//! Sends one client's requests in the order its hooks were called.

use std::sync::Mutex;
use tokio::sync::oneshot;

use super::worker::lock;

/// Calls run as separate tasks, which wake in any order after a restart they
/// waited on together.
#[derive(Default)]
pub(super) struct Turns(Mutex<Option<oneshot::Receiver<()>>>);

/// A place in the order, given up on drop.
pub(super) struct Turn {
    previous: oneshot::Receiver<()>,
    _done: oneshot::Sender<()>,
}

impl Turns {
    pub fn take(&self) -> Turn {
        let (done, next) = oneshot::channel();
        let previous = lock(&self.0).replace(next);
        Turn {
            previous: previous.unwrap_or_else(|| oneshot::channel().1),
            _done: done,
        }
    }
}

impl Turn {
    /// Resolves once the turn taken before this one has been dropped.
    pub async fn wait(&mut self) {
        let _ = (&mut self.previous).await;
    }
}
