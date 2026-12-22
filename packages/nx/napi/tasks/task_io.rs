//! Each task's pid, hash inputs and outputs, for the JS that subscribes to
//! them (Nx Cloud). Calls from JS reach the subscribers before they return;
//! the native orchestrator's thread reaches them through threadsafe functions.

use std::cell::RefCell;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::{Arc, RwLock};

use napi::bindgen_prelude::{FromNapiValue, Function, FunctionRef, JsValue, ToNapiValue, Unknown};
#[cfg(not(target_arch = "wasm32"))]
use napi::threadsafe_function::ThreadsafeFunction;
use napi::{Env, Result, sys};

use nx_core::tasks::task_io as core;

use crate::tasks::task_hasher::HashInputs;

/// The pid of a task's main process, not of the processes it spawns
#[napi(object)]
#[derive(Clone, Debug)]
pub struct TaskPidUpdate {
    pub task_id: String,
    pub pid: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct TaskInputInfo {
    pub task_id: String,
    pub inputs: HashInputs,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct TaskOutputsUpdate {
    pub task_id: String,
    pub outputs: Vec<String>,
}

impl From<core::TaskPidUpdate> for TaskPidUpdate {
    fn from(update: core::TaskPidUpdate) -> Self {
        Self {
            task_id: update.task_id,
            pid: update.pid,
        }
    }
}

impl From<core::TaskInputInfo> for TaskInputInfo {
    fn from(info: core::TaskInputInfo) -> Self {
        Self {
            task_id: info.task_id,
            inputs: info.inputs.into(),
        }
    }
}

impl From<core::TaskOutputsUpdate> for TaskOutputsUpdate {
    fn from(update: core::TaskOutputsUpdate) -> Self {
        Self {
            task_id: update.task_id,
            outputs: update.outputs,
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
type Tsfn<T> = ThreadsafeFunction<T, (), T, napi::Status, false, true>;

/// The subscribers the native orchestrator's thread calls
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Default)]
pub struct ThreadedSubscribers {
    pids: Arc<RwLock<Vec<Arc<Tsfn<TaskPidUpdate>>>>>,
    inputs: Arc<RwLock<Vec<Arc<Tsfn<TaskInputInfo>>>>>,
    outputs: Arc<RwLock<Vec<Arc<Tsfn<TaskOutputsUpdate>>>>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl ThreadedSubscribers {
    /// Resolves once every subscriber has run, or fails as Node shuts down
    pub async fn pid(&self, update: TaskPidUpdate) -> anyhow::Result<()> {
        let subscribers = self.pids.read().unwrap().clone();
        for subscriber in subscribers {
            closing(subscriber.call_async_catch(update.clone()).await)?;
        }
        Ok(())
    }

    /// Resolves once every subscriber has run, or fails as Node shuts down
    pub async fn inputs(&self, info: TaskInputInfo) -> anyhow::Result<()> {
        let subscribers = self.inputs.read().unwrap().clone();
        for subscriber in subscribers {
            closing(subscriber.call_async_catch(info.clone()).await)?;
        }
        Ok(())
    }

    /// Resolves once every subscriber has run, or fails as Node shuts down
    pub async fn outputs(&self, update: TaskOutputsUpdate) -> anyhow::Result<()> {
        let subscribers = self.outputs.read().unwrap().clone();
        for subscriber in subscribers {
            closing(subscriber.call_async_catch(update.clone()).await)?;
        }
        Ok(())
    }
}

/// Skips a subscriber that threw or returned a value, as `notify` does
#[cfg(not(target_arch = "wasm32"))]
fn closing(called: Result<()>) -> anyhow::Result<()> {
    match called {
        Err(e) if e.status == napi::Status::Closing => Err(e.into()),
        _ => Ok(()),
    }
}

/// A `TaskInputInfo` whose inputs are still the JS object JS passed, so the
/// file lists are not copied into Rust and back for each subscriber
#[derive(Clone)]
struct JsTaskInputInfo {
    task_id: String,
    inputs: sys::napi_value,
}

impl ToNapiValue for JsTaskInputInfo {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        let mut object = napi::bindgen_prelude::Object::new(&Env::from(env))?;
        object.set("taskId", val.task_id)?;
        object.set("inputs", unsafe {
            Unknown::from_napi_value(env, val.inputs)?
        })?;
        Ok(object.raw())
    }
}

#[derive(Default)]
struct Subscribers {
    pids: Vec<FunctionRef<TaskPidUpdate, ()>>,
    inputs: Vec<FunctionRef<JsTaskInputInfo, ()>>,
    outputs: Vec<FunctionRef<TaskOutputsUpdate, ()>>,
    #[cfg(not(target_arch = "wasm32"))]
    threaded: ThreadedSubscribers,
    cleanup_registered: bool,
}

thread_local! {
    // Per JS thread: a reference is only valid in the env that made it
    static SUBSCRIBERS: RefCell<Subscribers> = RefCell::default();
}

/// Adds a subscriber, dropped before its env is torn down
fn subscribe(env: &Env, add: impl FnOnce(&mut Subscribers) -> Result<()>) -> Result<()> {
    SUBSCRIBERS.with(|s| {
        let mut s = s.borrow_mut();
        if !s.cleanup_registered {
            env.add_env_cleanup_hook((), |_| {
                SUBSCRIBERS.with(|s| s.take());
            })?;
            s.cleanup_registered = true;
        }
        add(&mut s)
    })
}

/// Calls each subscriber before it returns, skipping one that throws or returns a value
fn notify<T: ToNapiValue + Clone>(
    env: &Env,
    pick: impl Fn(&Subscribers) -> &Vec<FunctionRef<T, ()>>,
    value: T,
) {
    // Taken first, so a subscriber may subscribe another
    let callbacks: Vec<Function<'_, T, ()>> = SUBSCRIBERS.with(|s| {
        pick(&s.borrow())
            .iter()
            .filter_map(|f| f.borrow_back(env).ok())
            .collect()
    });
    for callback in callbacks {
        let _ = callback.call(value.clone());
    }
}

/// What Nx Cloud's client reads from `nx/src/tasks-runner/task-io-service`
#[napi(js_name = "TaskIOService")]
pub struct TaskIoService {}

#[napi]
impl TaskIoService {
    #[napi]
    pub fn subscribe_to_task_pids(
        &self,
        env: Env,
        #[napi(ts_arg_type = "(update: TaskPidUpdate) => void")] callback: Function<
            TaskPidUpdate,
            (),
        >,
    ) -> Result<()> {
        subscribe(&env, |s| {
            #[cfg(not(target_arch = "wasm32"))]
            s.threaded.pids.write().unwrap().push(Arc::new(
                callback
                    .build_threadsafe_function()
                    .weak::<true>()
                    .build()?,
            ));
            s.pids.push(callback.create_ref()?);
            Ok(())
        })
    }

    #[napi]
    pub fn subscribe_to_task_inputs(
        &self,
        env: Env,
        #[napi(ts_arg_type = "(info: TaskInputInfo) => void")] callback: Function<
            TaskInputInfo,
            (),
        >,
    ) -> Result<()> {
        subscribe(&env, |s| {
            #[cfg(not(target_arch = "wasm32"))]
            s.threaded.inputs.write().unwrap().push(Arc::new(
                callback
                    .build_threadsafe_function()
                    .weak::<true>()
                    .build()?,
            ));
            let callback: Function<JsTaskInputInfo, ()> =
                unsafe { Function::from_napi_value(env.raw(), callback.value().value)? };
            s.inputs.push(callback.create_ref()?);
            Ok(())
        })
    }

    #[napi]
    pub fn subscribe_to_task_outputs(
        &self,
        env: Env,
        #[napi(ts_arg_type = "(update: TaskOutputsUpdate) => void")] callback: Function<
            TaskOutputsUpdate,
            (),
        >,
    ) -> Result<()> {
        subscribe(&env, |s| {
            #[cfg(not(target_arch = "wasm32"))]
            s.threaded.outputs.write().unwrap().push(Arc::new(
                callback
                    .build_threadsafe_function()
                    .weak::<true>()
                    .build()?,
            ));
            s.outputs.push(callback.create_ref()?);
            Ok(())
        })
    }
}

#[napi(js_name = "getTaskIOService")]
pub fn get_task_io_service() -> TaskIoService {
    TaskIoService {}
}

#[napi]
pub fn has_task_pid_subscribers() -> bool {
    SUBSCRIBERS.with(|s| !s.borrow().pids.is_empty())
}

/// Lets the hasher skip collecting inputs nobody reads
#[napi]
pub fn has_task_input_subscribers() -> bool {
    SUBSCRIBERS.with(|s| !s.borrow().inputs.is_empty())
}

/// The parts of a `Task` `registerTaskProcessStart` reads
#[napi(object)]
pub struct StartedTask {
    pub id: String,
    pub ultracache: Option<StartedTaskUltracache>,
}

/// A string, not `UltracacheMode`, so an unknown mode records as JS did
#[napi(object)]
pub struct StartedTaskUltracache {
    pub mode: Option<String>,
}

/// Tells the pid subscribers, unless the task's `ultracache.mode` is `off`, and
/// registers the process for metrics either way: the opt-out covers reporting,
/// not the cleanup and orphan reaping metrics drive
#[napi]
pub fn register_task_process_start(env: Env, task: StartedTask, pid: u32) {
    #[cfg(not(target_arch = "wasm32"))]
    nx_core::metrics::collector::process_metrics()
        .register_task_process(task.id.clone(), pid as i32);
    let off = task.ultracache.and_then(|u| u.mode).as_deref() == Some("off");
    if !off {
        notify(
            &env,
            |s| &s.pids,
            TaskPidUpdate {
                task_id: task.id,
                pid,
            },
        );
    }
}

#[napi]
pub fn notify_task_inputs(
    env: Env,
    task_id: String,
    #[napi(ts_arg_type = "HashInputs")] inputs: Unknown,
) {
    let info = JsTaskInputInfo {
        task_id,
        inputs: inputs.value().value,
    };
    notify(&env, |s| &s.inputs, info);
}

#[napi]
pub fn notify_task_outputs(env: Env, task_id: String, outputs: Vec<String>) {
    notify(&env, |s| &s.outputs, TaskOutputsUpdate { task_id, outputs });
}

/// This JS thread's subscribers, for the native orchestrator's thread
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn threaded_subscribers() -> ThreadedSubscribers {
    SUBSCRIBERS.with(|s| s.borrow().threaded.clone())
}
