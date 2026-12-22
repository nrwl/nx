//! What WASI cannot tell the WASM binding about its process and machine, or
//! do for it, asked of Node once while the binding registers

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;

use napi::bindgen_prelude::{Buffer, FnArgs, Function, FunctionRef, JsObjectValue, Object};
use nx_child_process::{Command, Output};
use nx_core::utils::host;

/// A JS function can only be called on the thread that loaded the binding.
/// Never dropped, since a release during shutdown can run after the env is gone.
type NodeFunction<Args, Return> = std::cell::OnceCell<(
    napi::sys::napi_env,
    std::mem::ManuallyDrop<FunctionRef<Args, Return>>,
)>;
/// `[file, args, shell, cwd, env]`
type SpawnArgs = FnArgs<(
    String,
    Vec<String>,
    bool,
    Option<String>,
    HashMap<String, String>,
)>;
type SpawnResult = (Option<String>, Option<i32>, Option<Buffer>, Option<Buffer>);

thread_local! {
    /// Node's check for whether a pid is running.
    static IS_PROCESS_ALIVE: NodeFunction<u32, bool> = const { std::cell::OnceCell::new() };
    /// Node's `spawnSync`, returning `[error, code, stdout, stderr]`.
    static SPAWN_SYNC: NodeFunction<SpawnArgs, SpawnResult> = const { std::cell::OnceCell::new() };
}

#[napi(module_exports)]
pub fn read_host_from_node(_exports: Object, env: napi::Env) -> napi::Result<()> {
    // An error here would fail the binding's load; the getters fall back instead.
    let _ = read_host(&env);
    Ok(())
}

fn read_host(env: &napi::Env) -> napi::Result<()> {
    let process: Object = env.get_global()?.get_named_property("process")?;
    host::set_process_id(process.get_named_property("pid")?);
    host::set_host_platform(process.get_named_property("platform")?);
    let get_builtin_module: Function<&str, Object> =
        process.get_named_property("getBuiltinModule")?;
    let os = get_builtin_module.call("os")?;
    let tmpdir: Function<(), String> = os.get_named_property("tmpdir")?;
    host::set_os_temp_dir(PathBuf::from(tmpdir.call(())?));
    let hostname: Function<(), String> = os.get_named_property("hostname")?;
    host::set_host_name(hostname.call(())?);
    // EPERM means the process exists but belongs to another user.
    let is_process_alive: Function<u32, bool> = env.run_script(
        "(pid) => { try { return process.kill(pid, 0) } catch (e) { return e.code === 'EPERM' } }",
    )?;
    let is_process_alive = std::mem::ManuallyDrop::new(is_process_alive.create_ref()?);
    IS_PROCESS_ALIVE.with(|cell| {
        let _ = cell.set((env.raw(), is_process_alive));
    });
    host::set_is_process_alive(is_process_alive_here);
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
    host::set_spawn_on_js_thread(spawn_sync_here);
    Ok(())
}

/// `None` off the JS thread that loaded the binding
fn is_process_alive_here(pid: u32) -> Option<bool> {
    IS_PROCESS_ALIVE.with(|cell| {
        let (env, is_process_alive) = cell.get()?;
        let env = napi::Env::from_raw(*env);
        is_process_alive.borrow_back(&env).ok()?.call(pid).ok()
    })
}

/// `None` off the JS thread that loaded the binding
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
