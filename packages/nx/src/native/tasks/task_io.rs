//! What the native orchestrator reports of each task's process, hash inputs and
//! outputs, for the JS that subscribes to them (Nx Cloud)

use crate::tasks::hashing::task_hasher::HashInputs;

/// The pid of a task's main process, not of the processes it spawns
#[derive(Clone, Debug)]
pub struct TaskPidUpdate {
    pub task_id: String,
    pub pid: u32,
}

#[derive(Clone, Debug)]
pub struct TaskInputInfo {
    pub task_id: String,
    pub inputs: HashInputs,
}

#[derive(Clone, Debug)]
pub struct TaskOutputsUpdate {
    pub task_id: String,
    pub outputs: Vec<String>,
}
