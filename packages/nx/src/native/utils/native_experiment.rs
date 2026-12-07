/// `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
/// default yet. The only reader of the variable: JS calls it through the
/// binding, so both sides always agree on the mode. WASM has no native half.
#[napi]
pub fn native_experiment_enabled() -> bool {
    !cfg!(target_arch = "wasm32")
        && std::env::var("NX_NATIVE_EXPERIMENT").is_ok_and(|value| value == "true")
}
