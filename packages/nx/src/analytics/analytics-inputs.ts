import valid = require('semver/functions/valid');
import { handleImport } from '../utils/handle-import';
import { isCI } from '../utils/is-ci';
import { getCurrentMachineId } from '../utils/machine-id-cache';

/**
 * The analytics inputs read by starting a process. For traced workers the host
 * resolves them once per daemon. The package manager can come from nx.json's
 * `cli.packageManager`, so after that changes a worker reports the old one
 * until the daemon restarts.
 */
export interface AnalyticsInputs {
  packageManager: { name: string; version: string };
  machineId: string | undefined;
}

/**
 * Set by the host for a traced plugin worker. A process the worker starts
 * marks its calls as reading the whole environment, so the worker reads these
 * instead.
 */
export const ANALYTICS_INPUTS_ENV = 'NX_PLUGIN_WORKER_ANALYTICS_INPUTS';

export async function resolveAnalyticsInputs(
  packageManager?: AnalyticsInputs['packageManager']
): Promise<AnalyticsInputs> {
  if (!packageManager) {
    // Imported on use: a process with analytics off never needs the module.
    const { detectPackageManager, getPackageManagerVersion } =
      await handleImport<typeof import('../utils/package-manager')>(
        '../utils/package-manager.js',
        __dirname
      );
    const name = detectPackageManager();
    // `<pm> --version` is a process spawn. The package manager that launched
    // nx already reported its version, and child nx processes inherit ours.
    const version = (process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION ??=
      getInvokingPackageManagerVersion(name) ?? getPackageManagerVersion(name));
    packageManager = { name, version };
  }
  return {
    packageManager,
    machineId: isCI() ? undefined : await getCurrentMachineId(),
  };
}

function getInvokingPackageManagerVersion(
  packageManager: string
): string | undefined {
  const [invoker, version] =
    process.env.npm_config_user_agent?.split(' ')[0].split('/') ?? [];
  return invoker === packageManager && valid(version) ? version : undefined;
}

/**
 * In a traced worker, the host's inputs or none, because resolving them here
 * starts processes. Elsewhere, this process's own.
 */
export async function analyticsInputs(): Promise<AnalyticsInputs | null> {
  if (!process.env.FSTRACE_OUT) {
    return resolveAnalyticsInputs();
  }
  try {
    return JSON.parse(process.env[ANALYTICS_INPUTS_ENV] ?? 'null');
  } catch {
    return null;
  }
}
