#[cfg(not(target_arch = "wasm32"))]
use napi::bindgen_prelude::*;
use std::path::PathBuf;

use crate::native::utils::file_lock;
#[cfg(not(target_arch = "wasm32"))]
use crate::native::utils::file_lock::FileLockError;

#[napi]
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub struct FileLock {
    #[napi]
    pub locked: bool,
    inner: file_lock::FileLock,
}

/// const lock = new FileLock('lockfile.lock');
/// if (lock.locked) {
///   lock.wait()
///   readFromCache()
/// } else {
///  lock.lock()
///  ... do some work
///  writeToCache()
///  lock.unlock()
/// }

#[napi]
#[cfg(not(target_arch = "wasm32"))]
impl FileLock {
    #[napi(constructor)]
    pub fn new(lock_file_path: PathBuf) -> anyhow::Result<Self> {
        let inner = file_lock::FileLock::new(lock_file_path)?;
        Ok(Self {
            locked: inner.locked,
            inner,
        })
    }

    #[napi]
    pub fn unlock(&mut self) -> Result<()> {
        Ok(self.with_inner(|inner| inner.unlock())?)
    }

    /// Whether anybody holds the lock, the caller included. A free lock is
    /// briefly taken and released to answer.
    #[napi]
    pub fn check(&mut self) -> Result<bool> {
        Ok(self.with_inner(|inner| inner.check())?)
    }

    #[napi(ts_return_type = "Promise<void>")]
    pub fn wait(&mut self, env: Env) -> napi::Result<PromiseRaw<'static, ()>> {
        if self.locked {
            let lock_file_path = self.inner.lock_file_path().to_path_buf();
            self.locked = false;
            let promise = env.spawn_future(async move {
                file_lock::wait_for_release(&lock_file_path, None)?;
                Ok(())
            })?;
            // SAFETY: PromiseRaw's inner napi_value is GC-managed by V8
            // and remains valid beyond this stack frame.
            Ok(unsafe {
                std::mem::transmute::<PromiseRaw<'_, ()>, PromiseRaw<'static, ()>>(promise)
            })
        } else {
            let promise = env.spawn_future(async move { Ok(()) })?;
            Ok(unsafe {
                std::mem::transmute::<PromiseRaw<'_, ()>, PromiseRaw<'static, ()>>(promise)
            })
        }
    }

    /// Resolves `true` once nobody holds the lock, `false` if `timeoutMs` passes
    /// first. `Infinity` is `wait()`; negative or NaN throws synchronously.
    /// Leaves `locked` as it was.
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn wait_timeout(
        &self,
        env: Env,
        timeout_ms: f64,
    ) -> napi::Result<PromiseRaw<'static, bool>> {
        let timeout = file_lock::timeout_from_ms(timeout_ms).map_err(to_napi_error)?;
        let lock_file_path = self.inner.lock_file_path().to_path_buf();
        let promise = env.spawn_future(async move {
            // The poll sleeps its thread, so keep it off the async workers.
            tokio::task::spawn_blocking(move || -> napi::Result<bool> {
                Ok(file_lock::wait_for_release(&lock_file_path, timeout)?)
            })
            .await
            .map_err(|e| napi::Error::from_reason(e.to_string()))?
        })?;
        // SAFETY: PromiseRaw's inner napi_value is GC-managed by V8
        // and remains valid beyond this stack frame.
        Ok(unsafe {
            std::mem::transmute::<PromiseRaw<'_, bool>, PromiseRaw<'static, bool>>(promise)
        })
    }

    #[napi]
    pub fn lock(&mut self) -> napi::Result<()> {
        Ok(self.with_inner(|inner| inner.lock())?)
    }

    /// `lock()` that gives up: `false` if the lock is still held after
    /// `timeoutMs`. `0` is a single attempt and `Infinity` is `lock()`;
    /// negative or NaN throws. As with `tryLock()`, `false` leaves `locked` true.
    #[napi]
    pub fn lock_timeout(&mut self, timeout_ms: f64) -> napi::Result<bool> {
        self.with_inner(|inner| inner.lock_timeout(timeout_ms))
            .map_err(to_napi_error)
    }

    /// Takes the lock without blocking; false means another handle holds it.
    #[napi(js_name = "tryLock")]
    pub fn try_lock_js(&mut self) -> napi::Result<bool> {
        Ok(self.with_inner(|inner| inner.try_lock())?)
    }

    /// JS reads and writes `locked` directly, so the core lock sees the
    /// current value for each call and the field gets the result back.
    fn with_inner<T>(&mut self, call: impl FnOnce(&mut file_lock::FileLock) -> T) -> T {
        self.inner.locked = self.locked;
        let result = call(&mut self.inner);
        self.locked = self.inner.locked;
        result
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn to_napi_error(error: FileLockError) -> napi::Error {
    match error {
        FileLockError::InvalidTimeout(_) => {
            napi::Error::new(napi::Status::InvalidArg, error.to_string())
        }
        FileLockError::Io(error) => error.into(),
    }
}

#[napi]
#[cfg(target_arch = "wasm32")]
impl FileLock {
    #[napi(constructor)]
    pub fn new(lock_file_path: PathBuf) -> anyhow::Result<Self> {
        let inner = file_lock::FileLock::new(lock_file_path)?;
        Ok(Self {
            locked: inner.locked,
            inner,
        })
    }
}
