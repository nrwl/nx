/// `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
/// default yet. The Rust counterpart of `nativeExperimentEnabled` in
/// `utils/native-experiment.ts`; nothing else reads the variable.
pub fn native_experiment_enabled() -> bool {
    !cfg!(target_arch = "wasm32")
        && std::env::var("NX_NATIVE_EXPERIMENT").is_ok_and(|value| value == "true")
}
