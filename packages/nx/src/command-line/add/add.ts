import { exec } from 'child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { readNxJson, type NxJsonConfiguration } from '../../config/nx-json';
import { runNxAsync } from '../../utils/child-process';
import { writeJsonFile } from '../../utils/fileutils';
import { logger } from '../../utils/logger';
import { output } from '../../utils/output';
import {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
} from '../../utils/package-manager';
import { acknowledgeDeclaredBuildScripts } from '../../utils/acknowledge-build-scripts';
import { handleErrors } from '../../utils/handle-errors';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';
import type { AddOptions } from './command-object';
import { normalizeVersionForNxJson } from '../init/implementation/dot-nx/add-nx-scripts';
import { gte } from 'semver';
import {
  runPluginInitGenerator,
  getFailedToInstallPluginErrorMessages,
} from '../init/configure-plugins';
import { globalSpinner } from '../../utils/spinner';
import { NxPackageJson } from '../../utils/package-json';
import { reportNxAddCommand } from '../../analytics';
import { daemonClient } from '../../daemon/client/client';

export function addHandler(options: AddOptions): Promise<number> {
  return handleErrors(options.verbose ?? false, async () => {
    output.addNewline();

    // Package managers write the lock file before node_modules is fully linked,
    // so a live daemon restarts mid-install and caches a graph whose plugins,
    // still being relinked, no longer resolve.
    await daemonClient.stop();

    const [pkgName, version] = parsePackageSpecifier(options.packageSpecifier);
    reportNxAddCommand(pkgName, version);
    const nxJson = readNxJson();

    await installPackage(pkgName, version, nxJson);
    await initializePlugin(pkgName, options, nxJson);

    output.success({
      title: `Package ${pkgName} added successfully.`,
    });
  });
}

export async function installPackage(
  pkgName: string,
  version: string,
  nxJson: NxJsonConfiguration
): Promise<void> {
  const spinner = globalSpinner.start(`Installing ${pkgName}@${version}...`);

  if (existsSync('package.json')) {
    const pm = detectPackageManager();
    const pmv = getPackageManagerVersion(pm);
    const pmc = getPackageManagerCommand(pm);

    // if we explicitly specify latest in yarn berry, it won't resolve the version
    let command =
      pm === 'yarn' && gte(pmv, '2.0.0') && version === 'latest'
        ? `${pmc.addDev} ${pkgName}`
        : `${pmc.addDev} ${pkgName}@${version}`;

    // pnpm 11+ fails the install when the plugin's own dependency tree
    // carries unacknowledged build scripts, and the plugin's generators can
    // only record allowBuilds decisions after this install. A plugin that
    // declares them in its package.json keeps the install strict; otherwise
    // warn and skip for this one install, like pnpm 10 did. pnpm 12 gave
    // `--config` a meaning of its own and takes the setting from the
    // environment instead.
    const env = { ...process.env };
    let restorePnpmWorkspace: (() => void) | undefined;
    if (pm === 'pnpm' && gte(pmv, '11.0.0')) {
      restorePnpmWorkspace = snapshotFile(
        join(workspaceRoot, 'pnpm-workspace.yaml')
      );
      if (
        !(await acknowledgeDeclaredBuildScripts(
          workspaceRoot,
          pm,
          pkgName,
          version
        ))
      ) {
        command += ' --config.strictDepBuilds=false';
        env.PNPM_CONFIG_STRICT_DEP_BUILDS = 'false';
      }
    }
    await new Promise<void>((resolve) =>
      exec(
        command,
        {
          windowsHide: true,
          env,
        },
        (error, stdout, stderr) => {
          if (error) {
            spinner.fail();
            output.addNewline();
            const errorOutput = [stdout.trim(), stderr.trim()]
              .filter(Boolean)
              .join('\n');
            logger.error(errorOutput);
            output.error({
              title: `Failed to install ${pkgName}. Please check the error above for more details.`,
            });
            // The decisions the plugin declared were recorded for a plugin
            // that never installed; put the file back.
            restorePnpmWorkspace?.();
            process.exit(1);
          }

          return resolve();
        }
      )
    );
  } else {
    const { installation } = nxJson;
    if (!installation) {
      throw new TypeError(
        'nx.json must define "installation" when there is no package.json'
      );
    }
    const plugins = (installation.plugins ??= {});
    plugins[pkgName] = normalizeVersionForNxJson(pkgName, version);
    writeJsonFile('nx.json', nxJson);

    try {
      await runNxAsync('--help', { silent: true });
    } catch (e) {
      // revert adding the plugin to nx.json
      delete plugins[pkgName];
      writeJsonFile('nx.json', nxJson);

      spinner.fail();
      output.addNewline();
      logger.error(e instanceof Error ? e.message : String(e));
      output.error({
        title: `Failed to install ${pkgName}. Please check the error above for more details.`,
      });
      process.exit(1);
    }
  }

  spinner.succeed();
}

function snapshotFile(path: string): () => void {
  const before = existsSync(path) ? readFileSync(path, 'utf-8') : null;
  return () =>
    before === null
      ? rmSync(path, { force: true })
      : writeFileSync(path, before);
}

async function initializePlugin(
  pkgName: string,
  options: AddOptions,
  nxJson: NxJsonConfiguration
): Promise<void> {
  let updatePackageScripts = false;
  if (
    coreNxPluginVersions.has(pkgName) &&
    (options.updatePackageScripts ||
      (options.updatePackageScripts === undefined &&
        nxJson.useInferencePlugins !== false &&
        process.env.NX_ADD_PLUGINS !== 'false'))
  ) {
    updatePackageScripts = true;
  }

  const spinner = globalSpinner.start(`Initializing ${pkgName}...`);

  try {
    await runPluginInitGenerator(
      pkgName,
      workspaceRoot,
      updatePackageScripts,
      options.verbose,
      undefined,
      options.__overrides_unparsed__ ?? []
    );
  } catch (e) {
    spinner.fail();
    output.addNewline();
    output.error({
      title: `Failed to initialize ${pkgName}`,
      bodyLines: getFailedToInstallPluginErrorMessages(e),
    });
    process.exit(1);
  }

  spinner.succeed();
}

function parsePackageSpecifier(
  packageSpecifier: string
): [pkgName: string, version: string] {
  const i = packageSpecifier.lastIndexOf('@');

  if (i <= 0) {
    const coreVersion = coreNxPluginVersions.get(packageSpecifier);
    if (coreVersion !== undefined) {
      return [packageSpecifier, coreVersion];
    }

    return [packageSpecifier, 'latest'];
  }

  const pkgName = packageSpecifier.substring(0, i);
  const version = packageSpecifier.substring(i + 1);

  return [pkgName, version];
}

export const coreNxPluginVersions = (
  require(require.resolve('nx/package.json')) as NxPackageJson & {
    'nx-migrations': Required<
      Pick<NonNullable<NxPackageJson['nx-migrations']>, 'packageGroup'>
    >;
  }
)['nx-migrations'].packageGroup.reduce(
  (map, entry) => {
    const packageName = typeof entry === 'string' ? entry : entry.package;
    const version = typeof entry === 'string' ? nxVersion : entry.version;
    return map.set(packageName, version);
  },
  // Package Name -> Desired Version
  new Map<string, string>()
);
