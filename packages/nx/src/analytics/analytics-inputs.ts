import type { NxJsonConfiguration } from '../config/nx-json';
import { readNxJson } from '../config/nx-json';
import { valid } from 'semver';
import { isAnalyticsEnabled } from '../utils/analytics-enabled';
import { isCI } from '../utils/is-ci';
import { getCurrentMachineId } from '../utils/machine-id-cache';
import {
  detectPackageManager,
  getPackageManagerVersion,
  type PackageManager,
} from '../utils/package-manager';
import { generateWorkspaceId } from '../utils/workspace-id';
import { workspaceRoot } from '../utils/workspace-root';

/** The analytics inputs that are read by starting a process. */
export interface AnalyticsInputs {
  workspaceId: string;
  packageManager: { name: string; version: string };
  machineId: string | undefined;
}

/**
 * Set by the host for a traced plugin worker. A process the worker starts
 * marks its calls as reading the whole environment, so the worker reads these
 * instead.
 */
export const ANALYTICS_INPUTS_ENV = 'NX_PLUGIN_WORKER_ANALYTICS_INPUTS';

/** `null` outside a git repository, where there is no telemetry. */
export async function resolveAnalyticsInputs(
  nxJson: NxJsonConfiguration | null
): Promise<AnalyticsInputs | null> {
  const workspaceId = generateWorkspaceId(workspaceRoot, nxJson);
  if (!workspaceId) {
    return null;
  }
  const name = detectPackageManager();
  return {
    workspaceId,
    packageManager: { name, version: packageManagerVersion(name) },
    machineId: isCI() ? undefined : await getCurrentMachineId(),
  };
}

// `<pm> --version` is a process spawn. The package manager that launched nx
// already reported its version, and child nx processes inherit ours.
function packageManagerVersion(name: PackageManager): string {
  return (process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION ??=
    getInvokingPackageManagerVersion(name) ?? getPackageManagerVersion(name));
}

function getInvokingPackageManagerVersion(
  packageManager: string
): string | undefined {
  const [invoker, version] =
    process.env.npm_config_user_agent?.split(' ')[0].split('/') ?? [];
  return invoker === packageManager && valid(version) ? version : undefined;
}

/** What the worker should read, or `undefined` when analytics is off. */
let forTracedWorker: Promise<string | undefined> | undefined;
export function analyticsInputsForTracedWorker(): Promise<string | undefined> {
  forTracedWorker ??= (async () => {
    try {
      const nxJson = readNxJson(workspaceRoot);
      return isAnalyticsEnabled(nxJson)
        ? JSON.stringify(await resolveAnalyticsInputs(nxJson))
        : undefined;
    } catch {
      return undefined;
    }
  })();
  return forTracedWorker;
}

/** The host's inputs in a traced worker, otherwise this process's own. */
export async function analyticsInputs(
  nxJson: NxJsonConfiguration | null
): Promise<AnalyticsInputs | null> {
  const fromHost = process.env.FSTRACE_OUT
    ? process.env[ANALYTICS_INPUTS_ENV]
    : undefined;
  if (fromHost) {
    try {
      return JSON.parse(fromHost);
    } catch {}
  }
  return resolveAnalyticsInputs(nxJson);
}
