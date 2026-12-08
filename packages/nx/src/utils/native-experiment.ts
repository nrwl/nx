import { IS_WASM, nativeExperimentEnabled as experimentSet } from '../native';

/**
 * `NX_NATIVE_EXPERIMENT=true` opts into native (Rust) rewrites that are not
 * the default yet, such as the task orchestrator. WASM has no native half.
 */
export function nativeExperimentEnabled(): boolean {
  return experimentSet() && !IS_WASM;
}
