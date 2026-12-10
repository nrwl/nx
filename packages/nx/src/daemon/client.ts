import { IS_WASM, nativeExperimentEnabled } from '../native';
import { DaemonClient } from './client/client';
import { NativeDaemonClient } from './client/native-client';

export const daemonClient: DaemonClient = createDaemonClient();

function createDaemonClient(): DaemonClient {
  // The WASM build has no Rust daemon client.
  return IS_WASM || !nativeExperimentEnabled()
    ? new DaemonClient()
    : new NativeDaemonClient();
}

export function isDaemonEnabled() {
  return daemonClient.enabled();
}
