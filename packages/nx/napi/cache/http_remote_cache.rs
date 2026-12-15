use std::path::PathBuf;

use napi::Status;

use crate::cache::cache::CachedResult;
use crate::native::cache::errors::HttpRemoteCacheErrors;
use crate::native::cache::http_remote_cache;

#[napi]
pub struct HttpRemoteCache {
    inner: http_remote_cache::HttpRemoteCache,
}

#[napi]
impl HttpRemoteCache {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self {
            inner: http_remote_cache::HttpRemoteCache::new(),
        }
    }

    #[napi]
    pub async fn retrieve(
        &self,
        hash: String,
        cache_directory: PathBuf,
    ) -> napi::Result<Option<CachedResult>> {
        self.inner
            .retrieve(hash, cache_directory)
            .await
            .map(|result| result.map(Into::into))
            .map_err(to_napi_error)
    }

    #[napi]
    pub async fn store(
        &self,
        hash: String,
        cache_directory: PathBuf,
        terminal_output: String,
        code: u32,
    ) -> napi::Result<bool> {
        self.inner
            .store(hash, cache_directory, terminal_output, code)
            .await
            .map_err(|error| match error.downcast::<HttpRemoteCacheErrors>() {
                Ok(error) => to_napi_error(error),
                Err(error) => error.into(),
            })
    }
}

// `Status` is a closed enum, so it is also the only channel we have for telling
// JS whether a failure is fatal. It arrives as `error.code`, and `cache.ts`
// reads it through `isFatalRemoteCacheError`. Keep the two in sync: a fatal
// variant must map to `InvalidArg`, a recoverable one to `GenericFailure`.
fn to_napi_error(err: HttpRemoteCacheErrors) -> napi::Error {
    let status = if err.is_fatal() {
        Status::InvalidArg
    } else {
        Status::GenericFailure
    };
    napi::Error::new(status, err.to_string())
}
