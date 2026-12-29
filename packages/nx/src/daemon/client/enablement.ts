import { readFileSync, statSync } from 'node:fs';
import { readNxJson } from '../../config/configuration';
import { hasNxJson, type NxJsonConfiguration } from '../../config/nx-json';
import { daemonEnablement, IS_WASM } from '../../native';
import { isCI } from '../../utils/is-ci';
import { output } from '../../utils/output';
import { workspaceRoot } from '../../utils/workspace-root';
import { isNxVersionMismatch } from '../is-nx-version-mismatch';
import {
  DAEMON_DIR_FOR_CURRENT_WORKSPACE,
  isDaemonDisabledForThisProcess,
  readDaemonDisabledMarker,
} from '../tmp-dir';

/** Whether this process uses the daemon, worked out once per reset. */
export class DaemonEnablement {
  private readonly nxJson: NxJsonConfiguration | null;
  private _enabled: boolean | undefined;
  private _disabledMarkerReason: string | undefined;

  /** `decidesInRust` needs a native build: WASM has no `daemonEnablement` */
  constructor(private readonly decidesInRust = false) {
    try {
      this.nxJson = readNxJson();
    } catch {
      this.nxJson = null;
    }
  }

  enabled() {
    if (this._enabled === undefined) {
      this._disabledMarkerReason = undefined;
      const useDaemonProcessOption = this.nxJson?.useDaemonProcess;
      if (this.decidesInRust) {
        const decision = daemonEnablement(workspaceRoot, {
          versionMismatch: isNxVersionMismatch(),
          useDaemonProcess: useDaemonProcessOption,
          disabledForThisProcess: isDaemonDisabledForThisProcess(),
          daemonDir: DAEMON_DIR_FOR_CURRENT_WORKSPACE,
        });
        this._disabledMarkerReason = decision.disabledMarkerReason;
        this._enabled = decision.enabled;
        return this._enabled;
      }
      const env = process.env.NX_DAEMON;

      // env takes precedence
      // option=true,env=false => no daemon
      // option=false,env=undefined => no daemon
      // option=false,env=false => no daemon

      // option=undefined,env=undefined => daemon
      // option=true,env=true => daemon
      // option=false,env=true => daemon

      // CI=true,env=undefined => no daemon
      // CI=true,env=false => no daemon
      // CI=true,env=true => daemon

      // docker=true,env=undefined => no daemon
      // docker=true,env=false => no daemon
      // docker=true,env=true => daemon
      // WASM => no daemon because file watching does not work
      // version mismatch => no daemon because the installed nx version differs from the running one

      // disabled marker,env=undefined => no daemon
      // disabled marker,env=true => daemon
      if (
        isNxVersionMismatch() ||
        ((isCI() || isDocker()) && env !== 'true') ||
        isDaemonDisabledForThisProcess() ||
        nxJsonIsNotPresent() ||
        (useDaemonProcessOption === undefined && env === 'false') ||
        (useDaemonProcessOption === true && env === 'false') ||
        (useDaemonProcessOption === false && env === undefined) ||
        (useDaemonProcessOption === false && env === 'false')
      ) {
        this._enabled = false;
      } else if (IS_WASM) {
        output.warn({
          title:
            'The Nx Daemon is unsupported in WebAssembly environments. Some things may be slower than or not function as expected.',
        });
        this._enabled = false;
      } else {
        this._disabledMarkerReason =
          env === 'true' ? undefined : readDaemonDisabledMarker();
        this._enabled = this._disabledMarkerReason === undefined;
      }
    }
    return this._enabled;
  }

  /**
   * Says why the daemon is off when the on-disk marker is the cause. Kept out
   * of `enabled()` so `nx reset`, which reads it to clear the marker, stays quiet.
   */
  warnIfDisabledByMarker() {
    this.enabled();
    if (this._disabledMarkerReason !== undefined) {
      warnDaemonDisabledByMarker(this._disabledMarkerReason);
    }
  }

  reset() {
    this._enabled = undefined;
  }
}

let warnedAboutDisabledMarker = false;

function warnDaemonDisabledByMarker(reason: string) {
  // A task's stderr is cached with its output, and the command that owns a
  // plugin worker prints this itself.
  if (
    warnedAboutDisabledMarker ||
    process.env.NX_TASK_TARGET_PROJECT ||
    global.NX_PLUGIN_WORKER
  ) {
    return;
  }
  warnedAboutDisabledMarker = true;
  const [summary] = reason.trim().split('\n');
  output.warn({
    title:
      'Nx Daemon is disabled for this workspace because of an earlier failure, so commands run slower.',
    bodyLines: [
      ...(summary ? [`Reason: ${summary}`] : []),
      'Run "nx reset --only-daemon" to turn it back on, or set NX_DAEMON=true to use it regardless.',
    ],
  });
}

/** Exported for tests: the warning fires once per process. */
export function resetDisabledMarkerWarningForTesting() {
  warnedAboutDisabledMarker = false;
}

function isDocker() {
  try {
    statSync('/.dockerenv');
    return true;
  } catch {
    try {
      return readFileSync('/proc/self/cgroup', 'utf8')?.includes('docker');
    } catch {}

    return false;
  }
}

function nxJsonIsNotPresent() {
  return !hasNxJson(workspaceRoot);
}
