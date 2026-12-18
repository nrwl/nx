//! What WASI cannot tell the WASM binding about its process. Node can, so the
//! binding asks it once while it registers.

use std::path::PathBuf;

#[cfg(target_arch = "wasm32")]
static PROCESS_ID: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
#[cfg(target_arch = "wasm32")]
static TEMP_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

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
    let tmpdir: Function<(), String> = get_builtin_module
        .call("os")?
        .get_named_property("tmpdir")?;
    let _ = TEMP_DIR.set(PathBuf::from(tmpdir.call(())?));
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
