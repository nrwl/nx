//! What WASI cannot tell the WASM binding about its process. Node can, so the
//! binding asks it once while it registers.

use std::path::PathBuf;

#[cfg(target_arch = "wasm32")]
static PROCESS_ID: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static TEMP_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static HOST_NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
thread_local! {
    /// Node's check for whether a pid is running. A JS function can only be
    /// called on the thread that loaded the binding. Never dropped, since a
    /// release during shutdown can run after the env is gone.
    static IS_PROCESS_ALIVE: std::cell::OnceCell<(
        napi::sys::napi_env,
        std::mem::ManuallyDrop<napi::bindgen_prelude::FunctionRef<u32, bool>>,
    )> = const { std::cell::OnceCell::new() };
}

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
    Ok(())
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
