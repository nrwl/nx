use std::cell::RefCell;
use std::collections::HashMap;

use napi::bindgen_prelude::{FromNapiValue, Object, ToNapiValue};
use napi::{Env, sys};
use nx_core::types::{self as core, SharedStr};

thread_local! {
    // Maps a string's address -> the JS string already created for it in the
    // current conversion. The SharedStr is kept alive in the entry so its
    // address cannot be freed and reused for a different string while the
    // cache holds it.
    static HANDLE_CACHE: RefCell<Option<HashMap<usize, (SharedStr, sys::napi_value)>>> =
        const { RefCell::new(None) };
}

/// Clears the handle cache when the installing conversion finishes.
pub struct SharedStrHandleCacheGuard {
    // !Send: napi handles are only valid on the JS thread that created them.
    _not_send: std::marker::PhantomData<*const ()>,
}

impl Drop for SharedStrHandleCacheGuard {
    fn drop(&mut self) {
        HANDLE_CACHE.with(|cache| *cache.borrow_mut() = None);
    }
}

/// Until the returned guard drops, converting a `SharedStr` on this thread
/// creates one JS string per unique allocation and reuses its handle for every
/// clone. napi handles are only valid within the native call that created
/// them, so install this around a single synchronous conversion and let the
/// guard drop before returning to JS. Not reentrant: a nested install replaces
/// the current cache.
pub fn install_handle_cache() -> SharedStrHandleCacheGuard {
    HANDLE_CACHE.with(|cache| *cache.borrow_mut() = Some(HashMap::new()));
    SharedStrHandleCacheGuard {
        _not_send: std::marker::PhantomData,
    }
}

// Borrows pooled keys during conversion instead of incrementing/decrementing
// their Arc for every task entry. Cache misses still retain the string.
unsafe fn shared_str_to_napi_value(
    env: sys::napi_env,
    val: &SharedStr,
) -> napi::Result<sys::napi_value> {
    let address = val.as_ptr() as usize;
    let cached = HANDLE_CACHE.with(|cache| {
        cache
            .borrow()
            .as_ref()
            .and_then(|entries| entries.get(&address).map(|(_, handle)| *handle))
    });
    if let Some(handle) = cached {
        return Ok(handle);
    }
    let handle = unsafe { <&str as ToNapiValue>::to_napi_value(env, val) }?;
    HANDLE_CACHE.with(|cache| {
        if let Some(entries) = cache.borrow_mut().as_mut() {
            entries.insert(address, (val.clone(), handle));
        }
    });
    Ok(handle)
}

/// Converts to a JS object whose keys and values use the handle cache.
pub struct SharedStrMap(core::SharedStrMap);

impl From<core::SharedStrMap> for SharedStrMap {
    fn from(map: core::SharedStrMap) -> Self {
        Self(map)
    }
}

impl FromNapiValue for SharedStrMap {
    unsafe fn from_napi_value(env: sys::napi_env, val: sys::napi_value) -> napi::Result<Self> {
        let entries = unsafe { HashMap::<String, String>::from_napi_value(env, val) }?;
        Ok(Self(
            entries
                .into_iter()
                .map(|(key, value)| (SharedStr::from(key), SharedStr::from(value)))
                .collect::<HashMap<_, _>>()
                .into(),
        ))
    }
}

impl ToNapiValue for SharedStrMap {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let object = Object::new(&Env::from(env))?;
        let object_raw = unsafe { Object::to_napi_value(env, object) }?;
        val.0.try_for_each(|key, value| {
            // Keep ordinary Set semantics, including inherited setters. Bulk
            // DefineProperty would change observable behavior for those keys.
            let key = unsafe { shared_str_to_napi_value(env, key) }?;
            let value = unsafe { shared_str_to_napi_value(env, &value) }?;
            napi::check_status!(unsafe { sys::napi_set_property(env, object_raw, key, value) })
        })?;
        Ok(object_raw)
    }
}
