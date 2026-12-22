//! What WASI cannot tell the WASM binding about its process and machine, or
//! do for it. Node can, so the binding asks it, or keeps a Node function to
//! call later, while it registers.

#[cfg(target_arch = "wasm32")]
use napi::bindgen_prelude::FnArgs;
#[cfg(target_arch = "wasm32")]
use nx_child_process::{Command, Output};
#[cfg(target_arch = "wasm32")]
use std::collections::HashMap;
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
static HOME_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static HOST_NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static PLATFORM: std::sync::OnceLock<String> = std::sync::OnceLock::new();
/// A JS function can only be called on the thread that loaded the binding.
/// Never dropped, since a release during shutdown can run after the env is gone.
#[cfg(target_arch = "wasm32")]
type NodeFunction<Args, Return> = std::cell::OnceCell<(
    napi::sys::napi_env,
    std::mem::ManuallyDrop<napi::bindgen_prelude::FunctionRef<Args, Return>>,
)>;
/// `[file, args, shell, cwd, env]`
#[cfg(target_arch = "wasm32")]
type SpawnArgs = FnArgs<(
    String,
    Vec<String>,
    bool,
    Option<String>,
    HashMap<String, String>,
)>;
#[cfg(target_arch = "wasm32")]
type SpawnResult = (
    Option<String>,
    Option<i32>,
    Option<napi::bindgen_prelude::Buffer>,
    Option<napi::bindgen_prelude::Buffer>,
);
#[cfg(target_arch = "wasm32")]
thread_local! {
    /// Node's check for whether a pid is running.
    static IS_PROCESS_ALIVE: NodeFunction<u32, bool> = const { std::cell::OnceCell::new() };
    /// Node's `spawnSync`, returning `[error, code, stdout, stderr]`.
    static SPAWN_SYNC: NodeFunction<SpawnArgs, SpawnResult> = const { std::cell::OnceCell::new() };
}

#[cfg(target_arch = "wasm32")]
struct CommandRequest {
    command: Command,
    reply: mpsc::Sender<io::Result<Output>>,
}

/// Where other threads send their commands while the JS thread serves them
#[cfg(target_arch = "wasm32")]
static COMMAND_REQUESTS: Mutex<Option<mpsc::Sender<CommandRequest>>> = Mutex::new(None);

#[cfg(target_arch = "wasm32")]
#[napi(module_exports)]
pub fn read_host_from_node(
    _exports: napi::bindgen_prelude::Object,
    env: napi::Env,
) -> napi::Result<()> {
    // An error here would fail the binding's load; the getters fall back instead.
    let _ = read_host(&env);
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn read_host(env: &napi::Env) -> napi::Result<()> {
    use napi::bindgen_prelude::{Function, JsObjectValue, Object};
    let process: Object = env.get_global()?.get_named_property("process")?;
    let _ = PROCESS_ID.set(process.get_named_property("pid")?);
    let _ = PLATFORM.set(process.get_named_property("platform")?);
    let get_builtin_module: Function<&str, Object> =
        process.get_named_property("getBuiltinModule")?;
    let os = get_builtin_module.call("os")?;
    let tmpdir: Function<(), String> = os.get_named_property("tmpdir")?;
    let _ = TEMP_DIR.set(PathBuf::from(tmpdir.call(())?));
    let hostname: Function<(), String> = os.get_named_property("hostname")?;
    let _ = HOST_NAME.set(hostname.call(())?);
    // EPERM means the process exists but belongs to another user.
    let is_process_alive: Function<u32, bool> = env.run_script(
        "(pid) => { try { return process.kill(pid, 0) } catch (e) { return e.code === 'EPERM' } }",
    )?;
    let is_process_alive = std::mem::ManuallyDrop::new(is_process_alive.create_ref()?);
    IS_PROCESS_ALIVE.with(|cell| {
        let _ = cell.set((env.raw(), is_process_alive));
    });
    let spawn_sync: Function<SpawnArgs, SpawnResult> = env.run_script(
        r#"(file, args, shell, cwd, env) => {
          try {
            const r = process.getBuiltinModule('child_process').spawnSync(file, args, {
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
              shell,
              cwd: cwd ?? undefined,
              env: { ...process.env, ...env },
            });
            if (r.error) throw r.error;
            return [null, r.status, r.stdout, r.stderr];
          } catch (e) {
            return [String(e?.message ?? e), null, null, null];
          }
        }"#,
    )?;
    let spawn_sync = std::mem::ManuallyDrop::new(spawn_sync.create_ref()?);
    SPAWN_SYNC.with(|cell| {
        let _ = cell.set((env.raw(), spawn_sync));
    });
    nx_child_process::set_wasm_runner(spawn_through_node);
    // Throws for a user with no home directory, so it goes last.
    let homedir: Function<(), String> = os.get_named_property("homedir")?;
    let _ = HOME_DIR.set(PathBuf::from(homedir.call(())?));
    Ok(())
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
    SPAWN_SYNC.with(|cell| {
        let (env, spawn_sync) = cell.get()?;
        let env = napi::Env::from_raw(*env);
        let args = (
            command.get_program().to_string(),
            command.get_args().to_vec(),
            command.is_shell(),
            command
                .get_current_dir()
                .map(|dir| dir.to_string_lossy().into_owned()),
            command.get_envs().iter().cloned().collect(),
        );
        let result = spawn_sync
            .borrow_back(&env)
            .and_then(|f| f.call(args.into()))
            .map_err(io::Error::other);
        Some(
            result.and_then(|(error, code, stdout, stderr)| match error {
                Some(error) => Err(io::Error::other(error)),
                None => Ok(Output {
                    code,
                    stdout: stdout.map(Vec::from).unwrap_or_default(),
                    stderr: stderr.map(Vec::from).unwrap_or_default(),
                }),
            }),
        )
    })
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
    IS_PROCESS_ALIVE.with(|cell| {
        let (env, is_process_alive) = cell.get()?;
        let env = napi::Env::from_raw(*env);
        is_process_alive.borrow_back(&env).ok()?.call(pid).ok()
    })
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

/// Node's `os.homedir()`, or `None` when it reported none.
#[cfg(target_arch = "wasm32")]
pub fn home_dir() -> Option<PathBuf> {
    HOME_DIR.get().cloned()
}
