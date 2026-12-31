//! One running worker and the requests waiting on it, and the slot that
//! holds the worker the client talks to.

use futures::future::{BoxFuture, Shared};
use interprocess::local_socket::tokio::SendHalf;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use tokio::sync::oneshot;
use tokio::task::AbortHandle;

use super::error::{Failure, IsolatedPluginClientError};
use super::graph_calls::WorkerRun;
use super::lifecycle::PluginHook;
use super::messages::HookOutcome;
use crate::native::ipc::framing::write_frame;

pub(super) type Reply = Result<(String, Answer), Failure>;

/// A result as the reader passes it on: decoded when its frame read in one
/// pass, or the frame for the caller to read.
pub(super) enum Answer {
    Frame(Vec<u8>),
    Hook(Box<HookOutcome>),
}

#[derive(Default)]
struct Responses {
    waiting: HashMap<String, oneshot::Sender<Reply>>,
    failed: Option<Failure>,
}

pub(super) struct Worker {
    pub pid: Option<u32>,
    /// Dropped to end the connection. Writes take `write_lock` so frames
    /// never interleave.
    writer: Mutex<Option<Arc<SendHalf>>>,
    write_lock: tokio::sync::Mutex<()>,
    responses: Mutex<Responses>,
    forwarding: AtomicBool,
    /// Shut down on purpose: its exit is expected.
    closed: AtomicBool,
    reader: Mutex<Option<AbortHandle>>,
    /// Set once it loads. A restart can change which hooks a plugin offers.
    offered: OnceLock<Vec<PluginHook>>,
    pub run: WorkerRun,
}

impl Worker {
    pub fn new(pid: Option<u32>, run: WorkerRun) -> Self {
        Self {
            pid,
            writer: Mutex::new(None),
            write_lock: tokio::sync::Mutex::new(()),
            responses: Mutex::default(),
            forwarding: AtomicBool::new(true),
            closed: AtomicBool::new(false),
            reader: Mutex::new(None),
            offered: OnceLock::new(),
            run,
        }
    }

    /// Connects the worker, whose output may already be forwarding.
    pub fn attach(&self, writer: SendHalf) {
        *lock(&self.writer) = Some(Arc::new(writer));
    }

    pub fn set_reader(&self, reader: AbortHandle) {
        *lock(&self.reader) = Some(reader);
    }

    pub fn offers(&self, hook: PluginHook) -> bool {
        self.offered
            .get()
            .is_some_and(|hooks| hooks.contains(&hook))
    }

    pub fn is_forwarding(&self) -> bool {
        self.forwarding.load(Ordering::SeqCst)
    }

    pub fn stop_forwarding(&self) {
        self.forwarding.store(false, Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Ends the connection, which the worker exits on. On Unix, requests in
    /// flight still take a reply that arrives.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.stop_forwarding();
        self.run.drop_trace();
        lock(&self.writer).take();
        // A named pipe stays open until both halves are gone, so this stops
        // reading replies too.
        #[cfg(windows)]
        self.disconnect();
    }

    pub fn disconnect(&self) {
        lock(&self.writer).take();
        if let Some(reader) = lock(&self.reader).take() {
            reader.abort();
        }
    }

    pub fn expect(&self, tx: String) -> oneshot::Receiver<Reply> {
        let (sender, receiver) = oneshot::channel();
        let mut responses = lock(&self.responses);
        if let Some(failure) = &responses.failed {
            let _ = sender.send(Err(failure.clone()));
        } else {
            responses.waiting.insert(tx, sender);
        }
        receiver
    }

    pub fn forget(&self, tx: &str) {
        lock(&self.responses).waiting.remove(tx);
    }

    pub fn answer(&self, tx: &str, reply: Reply) {
        if let Some(sender) = lock(&self.responses).waiting.remove(tx) {
            let _ = sender.send(reply);
        }
    }

    /// Fails every request waiting on this worker, and any made later: one
    /// may still be encoding. Returns how many were waiting.
    pub fn fail(&self, failure: Failure) -> usize {
        let waiting = {
            let mut responses = lock(&self.responses);
            responses.failed.get_or_insert_with(|| failure.clone());
            std::mem::take(&mut responses.waiting)
        };
        let count = waiting.len();
        for (_, sender) in waiting {
            let _ = sender.send(Err(failure.clone()));
        }
        count
    }

    pub async fn write(&self, payload: &[u8]) -> Result<(), Failure> {
        let _turn = self.write_lock.lock().await;
        let writer = lock(&self.writer)
            .clone()
            .ok_or(IsolatedPluginClientError::NotConnected)?;
        write_frame(&mut &*writer, payload)
            .await
            .map_err(|e| IsolatedPluginClientError::Io(e.to_string()).into())
    }
}

/// A start, which gives the loaded worker.
pub(super) type Connecting = Shared<BoxFuture<'static, Result<Arc<Worker>, Failure>>>;

pub(super) enum LiveWorker {
    Running(Arc<Worker>),
    Starting(Connecting),
}

/// The worker the client talks to, and the start of the next one.
#[derive(Default)]
pub(super) struct WorkerSlot(Mutex<Slot>);

#[derive(Default)]
struct Slot {
    worker: Option<Arc<Worker>>,
    /// The worker answered its `load`.
    alive: bool,
    connecting: Option<(u64, Connecting)>,
    generation: u64,
}

impl WorkerSlot {
    pub fn alive(&self) -> bool {
        lock(&self.0).alive
    }

    /// The worker, if it is alive.
    pub fn live(&self) -> Option<Arc<Worker>> {
        lock(&self.0).live()
    }

    pub fn current(&self) -> Option<Arc<Worker>> {
        lock(&self.0).worker.clone()
    }

    pub fn install(&self, worker: Arc<Worker>) {
        lock(&self.0).worker = Some(worker);
    }

    /// Marks `worker` alive with the hooks it offers, unless another worker
    /// took its place.
    pub fn mark_loaded(&self, worker: &Arc<Worker>, offered: Vec<PluginHook>) {
        let _ = worker.offered.set(offered);
        let mut slot = lock(&self.0);
        if slot.holds(worker) {
            slot.alive = true;
        }
    }

    /// Takes `worker` out of service, unless another worker took its place.
    /// The next hook call starts a new one.
    pub fn mark_unusable(&self, worker: &Arc<Worker>) {
        worker.stop_forwarding();
        let mut slot = lock(&self.0);
        if slot.holds(worker) {
            slot.alive = false;
            slot.connecting = None;
            // A later report about it must not touch the start that follows.
            slot.worker = None;
        }
    }

    /// The live worker, else the start in flight, else one begun from `start`,
    /// which gets the start's generation.
    pub fn live_or_start(&self, start: impl FnOnce(u64) -> Connecting) -> LiveWorker {
        let mut slot = lock(&self.0);
        if let Some(worker) = slot.live() {
            return LiveWorker::Running(worker);
        }
        if let Some((_, connecting)) = &slot.connecting {
            return LiveWorker::Starting(connecting.clone());
        }
        slot.generation += 1;
        let connecting = start(slot.generation);
        slot.connecting = Some((slot.generation, connecting.clone()));
        LiveWorker::Starting(connecting)
    }

    /// The start in flight while no worker is alive.
    pub fn starting(&self) -> Option<Connecting> {
        let slot = lock(&self.0);
        (!slot.alive)
            .then(|| slot.connecting.as_ref().map(|(_, c)| c.clone()))
            .flatten()
    }

    /// Lets the next caller retry a start that failed.
    pub fn start_failed(&self, generation: u64) {
        let mut slot = lock(&self.0);
        if matches!(&slot.connecting, Some((g, _)) if *g == generation) {
            slot.connecting = None;
        }
    }

    /// Takes the worker if `allowed` and no start is in flight. Dropping a
    /// start would let the next hook call begin another, and one of the two
    /// workers would never be closed. `allowed` runs under the slot's lock, so
    /// a call that found the worker alive cannot lose it to a stale answer.
    pub fn take_if(&self, allowed: impl FnOnce() -> bool) -> Option<Arc<Worker>> {
        let mut slot = lock(&self.0);
        if (!slot.alive && slot.connecting.is_some()) || !allowed() {
            return None;
        }
        slot.alive = false;
        slot.connecting = None;
        slot.worker.take()
    }
}

impl Slot {
    fn live(&self) -> Option<Arc<Worker>> {
        self.worker.clone().filter(|_| self.alive)
    }

    fn holds(&self, worker: &Arc<Worker>) -> bool {
        self.worker.as_ref().is_some_and(|w| Arc::ptr_eq(w, worker))
    }
}

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;

    fn start(_: u64) -> Connecting {
        futures::future::pending().boxed().shared()
    }

    #[test]
    fn a_request_made_as_its_worker_fails_gets_the_failure() {
        let worker = Worker::new(None, WorkerRun::default());
        let failure = IsolatedPluginClientError::Timeout("the first cause".into());
        assert_eq!(worker.fail(failure.into()), 0);
        worker.fail(IsolatedPluginClientError::NotConnected.into());

        let Ok(Err(failure)) = worker.expect("late".into()).try_recv() else {
            panic!("the request was left waiting");
        };
        assert_eq!(failure.client().unwrap().to_string(), "the first cause");
    }

    #[test]
    fn a_call_that_found_its_worker_alive_hears_how_it_failed() {
        let slot = WorkerSlot::default();
        let worker = Arc::new(Worker::new(None, WorkerRun::default()));
        slot.install(worker.clone());
        slot.mark_loaded(&worker, vec![]);
        let LiveWorker::Running(found) = slot.live_or_start(start) else {
            panic!("the worker is alive");
        };

        slot.mark_unusable(&worker);
        worker.fail(IsolatedPluginClientError::Timeout("the cause".into()).into());

        let Ok(Err(failure)) = found.expect("late".into()).try_recv() else {
            panic!("the request was left waiting");
        };
        assert_eq!(failure.client().unwrap().to_string(), "the cause");
    }

    #[test]
    fn each_worker_answers_for_its_own_hooks() {
        let slot = WorkerSlot::default();
        let first = Arc::new(Worker::new(None, WorkerRun::default()));
        slot.install(first.clone());
        slot.mark_loaded(&first, vec![PluginHook::CreateNodes]);
        slot.mark_unusable(&first);

        let second = Arc::new(Worker::new(None, WorkerRun::default()));
        slot.install(second.clone());
        slot.mark_loaded(&second, vec![PluginHook::CreateMetadata]);

        let LiveWorker::Running(found) = slot.live_or_start(start) else {
            panic!("the worker is alive");
        };
        assert!(found.offers(PluginHook::CreateMetadata));
        assert!(!found.offers(PluginHook::CreateNodes));
        assert!(first.offers(PluginHook::CreateNodes));
    }

    #[test]
    fn a_worker_reported_twice_leaves_the_next_start_alone() {
        let slot = WorkerSlot::default();
        let worker = Arc::new(Worker::new(None, WorkerRun::default()));
        slot.install(worker.clone());
        slot.mark_loaded(&worker, vec![]);

        slot.mark_unusable(&worker);
        assert!(matches!(slot.live_or_start(start), LiveWorker::Starting(_)));
        slot.mark_unusable(&worker);

        assert!(slot.starting().is_some());
    }

    #[test]
    fn a_worker_in_use_is_not_taken() {
        let slot = WorkerSlot::default();
        let worker = Arc::new(Worker::new(None, WorkerRun::default()));
        slot.install(worker.clone());
        slot.mark_loaded(&worker, vec![]);

        assert!(slot.take_if(|| false).is_none());
        assert!(slot.alive());
        assert!(slot.take_if(|| true).is_some());
        assert!(!slot.alive());
    }
}
