use crate::native::utils::native_experiment;

/// `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
/// default yet. The only reader of the variable. It ignores WASM: a feature
/// with no WASM build checks `IS_WASM` itself.
#[napi]
pub fn native_experiment_enabled() -> bool {
    native_experiment::native_experiment_enabled()
}
