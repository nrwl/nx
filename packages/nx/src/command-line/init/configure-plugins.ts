import { bold } from 'picocolors';

import {
  detectPackageManager,
  getPackageManagerCommand,
  PackageManagerCommands,
} from '../../utils/package-manager';
import { output } from '../../utils/output';
import { GeneratorsJsonEntry } from '../../config/misc-interfaces';
import { workspaceRoot } from '../../utils/workspace-root';
import { addDepsToPackageJson, runInstall } from './implementation/utils';
import { isAngularPluginInstalled } from '../../adapter/angular-json';
import {
  isAggregateCreateNodesError,
  isProjectConfigurationsError,
  isProjectsWithNoNameError,
} from '../../project-graph/error-types';
import { getGeneratorInformation } from '../generate/generator-utils';
import { join } from 'path';
import { existsSync } from 'fs';
import { readNxJson } from '../../config/configuration';
import { nxVersion } from '../../utils/versions';
import { runNxSync } from '../../utils/child-process';
import { writeJsonFile } from '../../utils/fileutils';
import { recordInitWrite } from './implementation/format';
import { globalSpinner } from '../../utils/spinner';

export function installPluginPackages(
  repoRoot: string,
  pmc: PackageManagerCommands = getPackageManagerCommand(),
  plugins: string[]
) {
  if (plugins.length === 0) {
    return;
  }
  if (existsSync(join(repoRoot, 'package.json'))) {
    const packageManager = detectPackageManager(repoRoot);
    addDepsToPackageJson(repoRoot, packageManager, plugins);
    runInstall(repoRoot, packageManager, pmc);
  } else {
    const nxJson = readNxJson(repoRoot);
    const installation = nxJson.installation;
    if (!installation) {
      throw new Error(
        'The "installation" entry in nx.json is required when there is no package.json.'
      );
    }
    installation.plugins ??= {};
    for (const plugin of plugins) {
      installation.plugins[plugin] = nxVersion;
    }
    const nxJsonPath = join(repoRoot, 'nx.json');
    writeJsonFile(nxJsonPath, nxJson);
    recordInitWrite(nxJsonPath);
    try {
      runNxSync('--version', { stdio: 'pipe' });
    } catch (e) {
      if ((e as any)?.stderr) process.stderr.write((e as any).stderr);
      throw e;
    }
  }
}

/**
 * Installs a plugin by running its init generator. It will change the file system tree passed in.
 * @param plugin The name of the plugin to install
 * @param repoRoot repo root
 * @param pmc package manager commands
 * @param updatePackageScripts whether to update package scripts
 * @param verbose whether to run in verbose mode
 * @param extraArgs additional arguments forwarded to the init generator
 * @returns void
 */
export async function runPluginInitGenerator(
  plugin: string,
  repoRoot: string = workspaceRoot,
  updatePackageScripts: boolean = false,
  verbose: boolean = false,
  pmc: PackageManagerCommands = getPackageManagerCommand(),
  extraArgs: string[] = []
): Promise<void> {
  let command = `g ${plugin}:init ${verbose ? '--verbose' : ''}`;

  try {
    const { schema } = getGeneratorInformation(
      plugin,
      'init',
      workspaceRoot,
      {}
    );

    if (!!schema.properties['keepExistingVersions']) {
      command += ` --keepExistingVersions`;
    }
    if (updatePackageScripts && !!schema.properties['updatePackageScripts']) {
      command += ` --updatePackageScripts`;
    }
  } catch {
    // init generator does not exist, so this function should noop
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      output.log({
        title: `No "init" generator found in ${plugin}. Skipping initialization.`,
      });
    }
    return;
  }
  if (extraArgs.length) {
    command += ` ${extraArgs.join(' ')}`;
  }
  runNxSync(command, {
    stdio: [0, 1, 2],
    cwd: repoRoot,
    windowsHide: true,
    packageManagerCommand: pmc,
  });
}

/**
 * Install plugins
 * Get the implementation of the plugin's init generator and run it
 * @returns a list of succeeded plugins and a map of failed plugins to errors
 */
export async function runPluginInitGenerators(
  plugins: string[],
  updatePackageScripts: boolean,
  pmc: PackageManagerCommands,
  repoRoot: string = workspaceRoot,
  verbose: boolean = false
): Promise<{
  succeededPlugins: string[];
  failedPlugins: { [plugin: string]: unknown };
}> {
  if (plugins.length === 0) {
    return {
      succeededPlugins: [],
      failedPlugins: {},
    };
  }
  let succeededPlugins = [];
  const failedPlugins: {
    [pluginName: string]: unknown;
  } = {};

  for (const plugin of plugins) {
    const spinner = globalSpinner.start('Installing plugin ' + plugin);
    try {
      await runPluginInitGenerator(
        plugin,
        repoRoot,
        updatePackageScripts,
        verbose,
        pmc
      );
      succeededPlugins.push(plugin);
      spinner.succeed('Installed plugin ' + plugin);
    } catch (e) {
      failedPlugins[plugin] = e;
      spinner.fail('Failed to install plugin ' + plugin);
    }
  }

  return {
    succeededPlugins,
    failedPlugins,
  };
}

/**
 * Configures plugins, installs them, and outputs the results
 * @returns a list of succeeded plugins and a map of failed plugins to errors
 */
export async function configurePlugins(
  plugins: string[],
  updatePackageScripts: boolean,
  pmc: PackageManagerCommands,
  repoRoot: string = workspaceRoot,
  verbose: boolean = false
): Promise<{
  succeededPlugins: string[];
  failedPlugins: { [plugin: string]: unknown };
}> {
  if (plugins.length === 0) {
    return {
      succeededPlugins: [],
      failedPlugins: {},
    };
  }

  output.log({ title: '🔨 Configuring plugins' });
  let { succeededPlugins, failedPlugins } = await runPluginInitGenerators(
    plugins,
    updatePackageScripts,
    pmc,
    repoRoot,
    verbose
  );

  if (succeededPlugins.length > 0) {
    output.success({
      title: 'Installed Plugins',
      bodyLines: succeededPlugins.map((p) => `- ${bold(p)}`),
    });
  }
  if (Object.keys(failedPlugins).length > 0) {
    output.error({
      title: `Failed to install plugins`,
      bodyLines: [
        'The following plugins were not installed:',
        ...Object.keys(failedPlugins).map((p) => `- ${bold(p)}`),
      ],
    });
    Object.entries(failedPlugins).forEach(([plugin, error]) => {
      output.error({
        title: `Failed to install ${plugin}`,
        bodyLines: getFailedToInstallPluginErrorMessages(error),
      });
    });
    output.error({
      title: `To install the plugins manually`,
      bodyLines: [
        'You may need to run commands to install the plugins:',
        ...Object.keys(failedPlugins).map(
          (p) => `- ${bold(pmc.exec + ' nx add ' + p)}`
        ),
      ],
    });
  }
  return { succeededPlugins, failedPlugins };
}

function findInitGenerator(
  generators: Record<string, GeneratorsJsonEntry>
): string | undefined {
  if (generators['init']) {
    return 'init';
  }

  const angularPluginInstalled = isAngularPluginInstalled();
  if (angularPluginInstalled && generators['ng-add']) {
    return 'ng-add';
  }

  return Object.keys(generators).find(
    (name) =>
      generators[name].aliases?.includes('init') ||
      (angularPluginInstalled && generators[name].aliases?.includes('ng-add'))
  );
}

export function getFailedToInstallPluginErrorMessages(e: any): string[] {
  const errorBodyLines = [];
  if (isProjectConfigurationsError(e) && e.errors.length > 0) {
    for (const error of e.errors) {
      if (isAggregateCreateNodesError(error)) {
        const innerErrors = error.errors;
        for (const [file, e] of innerErrors) {
          if (file) {
            errorBodyLines.push(`  - ${bold(file)}: ${e.message}`);
          } else {
            errorBodyLines.push(`  - ${e.message}`);
          }
          if (e.stack) {
            const innerStackTrace =
              '    ' + e.stack.split('\n')?.join('\n    ');
            errorBodyLines.push(innerStackTrace);
          }
        }
      } else if (!isProjectsWithNoNameError(error)) {
        // swallow ProjectsWithNameError
        if (error.message) {
          errorBodyLines.push(`  - ${error.message}`);
        }
        if (error.stack) {
          const innerStackTrace =
            '    ' + error.stack.split('\n')?.join('\n    ');
          errorBodyLines.push(innerStackTrace);
        }
      }
    }
  } else {
    if (e.message) {
      errorBodyLines.push(`  - ${e.message}`);
    }
    if (e.stack) {
      const innerStackTrace = '    ' + e.stack.split('\n')?.join('\n    ');
      errorBodyLines.push(innerStackTrace);
    }
  }
  return errorBodyLines;
}
