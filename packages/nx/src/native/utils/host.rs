//! What WASI cannot tell the WASM binding about its process and machine, or
//! do for it. Node can, so the binding asks it, or hands over a Node-backed
//! function to call later, while it registers. The answers are kept here.

#[cfg(target_arch = "wasm32")]
use nx_child_process::{Command, Output};
#[cfg(target_arch = "wasm32")]
use std::io;
use std::path::PathBuf;
#[cfg(target_arch = "wasm32")]
use std::sync::{Mutex, PoisonError, mpsc};

#[cfg(target_arch = "wasm32")]
static PROCESS_ID: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static TEMP_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static HOST_NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static PLATFORM: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Node's check for whether a pid is running. `None` off the JS thread that
/// loaded the binding.
#[cfg(target_arch = "wasm32")]
pub type IsProcessAlive = fn(u32) -> Option<bool>;
/// Node's `spawnSync`. `None` off the JS thread that loaded the binding.
#[cfg(target_arch = "wasm32")]
pub type SpawnOnJsThread = fn(&Command) -> Option<io::Result<Output>>;

#[cfg(target_arch = "wasm32")]
static IS_PROCESS_ALIVE: std::sync::OnceLock<IsProcessAlive> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static SPAWN_ON_JS_THREAD: std::sync::OnceLock<SpawnOnJsThread> = std::sync::OnceLock::new();

#[cfg(target_arch = "wasm32")]
struct CommandRequest {
    command: Command,
    reply: mpsc::Sender<io::Result<Output>>,
}

/// Where other threads send their commands while the JS thread serves them
#[cfg(target_arch = "wasm32")]
static COMMAND_REQUESTS: Mutex<Option<mpsc::Sender<CommandRequest>>> = Mutex::new(None);

/// Keeps the pid Node reported
#[cfg(target_arch = "wasm32")]
pub fn set_process_id(pid: u32) {
    let _ = PROCESS_ID.set(pid);
}

/// Keeps Node's `os.tmpdir()`
#[cfg(target_arch = "wasm32")]
pub fn set_os_temp_dir(dir: PathBuf) {
    let _ = TEMP_DIR.set(dir);
}

/// Keeps Node's `os.hostname()`
#[cfg(target_arch = "wasm32")]
pub fn set_host_name(name: String) {
    let _ = HOST_NAME.set(name);
}

/// Keeps Node's `process.platform`
#[cfg(target_arch = "wasm32")]
pub fn set_host_platform(platform: String) {
    let _ = PLATFORM.set(platform);
}

#[cfg(target_arch = "wasm32")]
pub fn set_is_process_alive(is_process_alive: IsProcessAlive) {
    let _ = IS_PROCESS_ALIVE.set(is_process_alive);
}

/// Starts every process through Node from here on
#[cfg(target_arch = "wasm32")]
pub fn set_spawn_on_js_thread(spawn: SpawnOnJsThread) {
    let _ = SPAWN_ON_JS_THREAD.set(spawn);
    nx_child_process::set_wasm_runner(spawn_through_node);
}

/// Runs `command` through Node on the JS thread: right here when this is that
/// thread, else by asking it while it serves in [`serve_commands_while`].
#[cfg(target_arch = "wasm32")]
fn spawn_through_node(command: &Command) -> io::Result<Output> {
    if let Some(output) = spawn_sync_here(command) {
        return output;
    }
    let requests = COMMAND_REQUESTS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::Unsupported,
                "Only the JS thread can start processes, and it isn't serving other threads now",
            )
        })?;
    let (reply, answer) = mpsc::channel();
    let stopped = || io::Error::other("The JS thread stopped serving commands");
    requests
        .send(CommandRequest {
            command: command.clone(),
            reply,
        })
        .map_err(|_| stopped())?;
    drop(requests);
    answer.recv().map_err(|_| stopped())?
}

/// `None` off the JS thread that loaded the binding
#[cfg(target_arch = "wasm32")]
fn spawn_sync_here(command: &Command) -> Option<io::Result<Output>> {
    SPAWN_ON_JS_THREAD.get()?(command)
}

/// Runs `work` in the thread pool while this thread, the JS thread, runs the
/// commands the pool asks for. The pool can't call Node itself, and a queued
/// call would wait for the event loop, which can't run until this napi call returns.
#[cfg(target_arch = "wasm32")]
pub fn serve_commands_while<T: Send>(work: impl FnOnce() -> T + Send) -> T {
    struct StopServing;
    impl Drop for StopServing {
        fn drop(&mut self) {
            COMMAND_REQUESTS
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take();
        }
    }
    let (sender, requests) = mpsc::channel::<CommandRequest>();
    *COMMAND_REQUESTS
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some(sender);
    let mut result = None;
    rayon::in_place_scope(|scope| {
        scope.spawn(|_| {
            let _stop = StopServing;
            result = Some(work());
        });
        // Ends once `work` is done and no thread still holds a sender.
        for request in requests {
            let output = spawn_sync_here(&request.command).unwrap_or_else(|| {
                Err(io::Error::other(
                    "Commands can only be served on the JS thread",
                ))
            });
            let _ = request.reply.send(output);
        }
    });
    result.expect("in_place_scope waits for the work")
}

/// This process's id. On WASM, the pid Node reported, or else a random id that
/// stays the same for the process.
pub fn process_id() -> u32 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::process::id()
    }
    #[cfg(target_arch = "wasm32")]
    {
        *PROCESS_ID.get_or_init(rand::random)
    }
}

/// Whether process `pid` is running, or `None` when Node can't be asked: off
/// the JS thread that loaded the binding.
#[cfg(target_arch = "wasm32")]
pub fn process_is_alive(pid: u32) -> Option<bool> {
    IS_PROCESS_ALIVE.get()?(pid)
}

/// Node's `process.platform`, since a WASM build's target OS is always WASI.
#[cfg(target_arch = "wasm32")]
pub fn host_platform() -> Option<&'static str> {
    PLATFORM.get().map(String::as_str)
}

/// Node's `os.hostname()`, which WASI can't ask for.
#[cfg(target_arch = "wasm32")]
pub fn host_name() -> Option<&'static str> {
    HOST_NAME.get().map(String::as_str)
}

/// The OS temp directory. On WASM, Node's `os.tmpdir()`, or else `$TMPDIR`,
/// then `/tmp`.
pub fn os_temp_dir() -> PathBuf {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::env::temp_dir()
    }
    #[cfg(target_arch = "wasm32")]
    {
        TEMP_DIR.get().cloned().unwrap_or_else(|| {
            std::env::var_os("TMPDIR").map_or_else(|| PathBuf::from("/tmp"), PathBuf::from)
        })
    }
}
