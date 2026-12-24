/// Returns a JSON array of `{ name, durationMs }` objects, or `null` if
/// profiling was not enabled. Called from the JS layer as it logs, and on exit.
///
/// Draining: the returned spans are removed from the store, so a second call
/// reports only what was recorded since the first. This keeps a long-lived
/// process (e.g. the daemon) from growing the list without bound and stops
/// repeat calls from double-reporting the same span.
///
/// ```js
/// // TypeScript
/// import { getNativeTimings } from './native-bindings';
/// const raw = getNativeTimings();
/// const entries = raw ? JSON.parse(raw) : [];
/// ```
#[napi]
pub fn get_native_timings() -> Option<String> {
    nx_core::profiler::get_native_timings()
}
