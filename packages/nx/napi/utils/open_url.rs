/// Open `url` in the user's default browser. Returns `true` if an opener
/// process was spawned, `false` if none could be (e.g. no `xdg-open`) or `url`
/// isn't `http(s)`, so the caller can tell the user instead of failing
/// silently. Never throws.
#[cfg(not(target_arch = "wasm32"))]
#[napi]
pub fn open_url(url: String) -> bool {
    crate::native::utils::open_url::open_url_native(&url)
}

/// wasm can't spawn a child process, so opening a browser is a no-op there. This
/// stub keeps `openUrl` exported on the wasm binding, so JS callers get the
/// documented `false` ("couldn't open") instead of a `TypeError` from calling a
/// missing export.
#[cfg(target_arch = "wasm32")]
#[napi]
pub fn open_url(_url: String) -> bool {
    false
}
