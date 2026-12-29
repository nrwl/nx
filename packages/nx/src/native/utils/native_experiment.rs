/// `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
/// default yet. The only reader of the variable. It ignores WASM: a feature
/// with no WASM build checks `IS_WASM` itself.
#[napi]
pub fn native_experiment_enabled() -> bool {
    std::env::var("NX_NATIVE_EXPERIMENT").is_ok_and(|value| value == "true")
}
