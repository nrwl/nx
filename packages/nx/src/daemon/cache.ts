import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'path';
import { DAEMON_DIR_FOR_CURRENT_WORKSPACE } from './tmp-dir';
import { readJsonFile, writeJsonFileAsync } from '../utils/fileutils';
import { nxVersion } from '../utils/versions';
import { nativeExperimentEnabled } from '../utils/native-experiment';
import { clientLogger } from './logger';
import {
  DaemonMismatchError,
  DaemonModeMismatchError,
  VersionMismatchError,
} from './client/daemon-socket-messenger';

export interface DaemonProcessJson {
  processId: number;
  socketPath: string;
  nxVersion: string;
  nativeExperiment: boolean;
}

export const serverProcessJsonPath = join(
  DAEMON_DIR_FOR_CURRENT_WORKSPACE,
  'server-process.json'
);

export function readDaemonProcessJsonCache(): DaemonProcessJson | null {
  try {
    const daemonJson = readJsonFile(serverProcessJsonPath);
    // If the daemon version doesn't match the client version, throw error
    if (daemonJson.nxVersion !== nxVersion) {
      clientLogger.log(
        `[Cache] Version mismatch: daemon=${daemonJson.nxVersion}, client=${nxVersion}`
      );
      throw new VersionMismatchError();
    }
    // A daemon serves only the mode it was started in, so a client on the
    // other side of NX_NATIVE_EXPERIMENT replaces it like a version change.
    // A daemon file from before the flag has no field and ran without it.
    const daemonNativeExperiment = daemonJson.nativeExperiment === true;
    if (daemonNativeExperiment !== nativeExperimentEnabled()) {
      clientLogger.log(
        `[Cache] NX_NATIVE_EXPERIMENT mismatch: daemon=${daemonNativeExperiment}, client=${nativeExperimentEnabled()}`
      );
      throw new DaemonModeMismatchError(daemonNativeExperiment);
    }
    return daemonJson;
  } catch (e) {
    if (e instanceof DaemonMismatchError) {
      throw e;
    }
    return null;
  }
}

export function deleteDaemonJsonProcessCache(): void {
  try {
    if (getDaemonProcessIdSync() === process.pid) {
      unlinkSync(serverProcessJsonPath);
    }
  } catch {}
}

export async function writeDaemonJsonProcessCache(
  daemonJson: DaemonProcessJson
): Promise<void> {
  await writeJsonFileAsync(serverProcessJsonPath, daemonJson, {
    appendNewLine: true,
  });
}

// Must be sync for the help output use case
export function getDaemonProcessIdSync(): number | null {
  if (!existsSync(serverProcessJsonPath)) {
    return null;
  }
  try {
    const daemonProcessJson = readJsonFile(serverProcessJsonPath);
    return daemonProcessJson.processId;
  } catch {
    return null;
  }
}
