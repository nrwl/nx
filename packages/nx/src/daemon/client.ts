import { IS_WASM, nativeExperimentEnabled } from '../native-bindings';
import { TsDaemonClient } from './client/ts-client';
import type { DaemonClient } from './client/daemon-client';
import { NativeDaemonClient } from './client/native-client';

export const daemonClient: DaemonClient = createDaemonClient();

function createDaemonClient(): DaemonClient {
  // The WASM build has no Rust daemon client.
  return IS_WASM || !nativeExperimentEnabled()
    ? new TsDaemonClient()
    : new NativeDaemonClient();
}

export function isDaemonEnabled() {
  return daemonClient.enabled();
}
