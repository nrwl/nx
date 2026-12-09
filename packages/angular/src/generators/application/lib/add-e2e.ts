import {
  Tree,
  addProjectConfiguration,
  ensurePackage,
  readNxJson,
} from '@nx/devkit/generators';
import { getPackageManagerCommand } from '@nx/devkit/workspace';
import { joinPathFragments } from '@nx/devkit/utils';
import {
  E2EWebServerDetails,
  readTargetDefaultsForTarget,
} from '@nx/devkit/internals/generators';
import { nxVersion } from '../../../utils/versions';
import type { NormalizedSchema } from './normalized-schema';

export async function addE2e(tree: Tree, options: NormalizedSchema) {
  const e2eWebServerInfo = getAngularE2EWebServerInfo(
    tree,
    options.name,
    options.port
  );

  if (options.e2eTestRunner === 'cypress') {
    const { configurationGenerator } = ensurePackage<
      typeof import('@nx/cypress')
    >('@nx/cypress', nxVersion);

    addProjectConfiguration(tree, options.e2eProjectName, {
      projectType: 'application',
      root: options.e2eProjectRoot,
      sourceRoot: joinPathFragments(options.e2eProjectRoot, 'src'),
      targets: {},
      tags: [],
      implicitDependencies: [options.name],
    });
    await configurationGenerator(tree, {
      project: options.e2eProjectName,
      directory: 'src',
      linter: options.linter,
      skipPackageJson: options.skipPackageJson,
      skipFormat: true,
      devServerTarget: e2eWebServerInfo.e2eDevServerTarget,
      baseUrl: e2eWebServerInfo.e2eWebServerAddress,
      webServerCommands: {
        default: e2eWebServerInfo.e2eWebServerCommand,
        production: e2eWebServerInfo.e2eCiWebServerCommand,
      },
      ciWebServerCommand: e2eWebServerInfo.e2eCiWebServerCommand,
      ciBaseUrl: e2eWebServerInfo.e2eCiBaseUrl,
      rootProject: options.rootProject,
    });
  } else if (options.e2eTestRunner === 'playwright') {
    const { configurationGenerator } = ensurePackage<
      typeof import('@nx/playwright')
    >('@nx/playwright', nxVersion);
    addProjectConfiguration(tree, options.e2eProjectName, {
      projectType: 'application',
      root: options.e2eProjectRoot,
      sourceRoot: joinPathFragments(options.e2eProjectRoot, 'src'),
      targets: {},
      implicitDependencies: [options.name],
    });
    await configurationGenerator(tree, {
      project: options.e2eProjectName,
      skipFormat: true,
      skipPackageJson: options.skipPackageJson,
      directory: 'src',
      js: false,
      linter: options.linter,
      enableTypedLinting: options.enableTypedLinting,
      webServerCommand: e2eWebServerInfo.e2eWebServerCommand,
      webServerAddress: e2eWebServerInfo.e2eWebServerAddress,
      ciWebServerCommand: e2eWebServerInfo.e2eCiWebServerCommand,
      ciWebServerAddress: e2eWebServerInfo.e2eCiBaseUrl,
      rootProject: options.rootProject,
    });
  }

  return e2eWebServerInfo.e2ePort;
}

function getAngularE2EWebServerInfo(
  tree: Tree,
  projectName: string,
  portOverride: number | undefined
): E2EWebServerDetails & { e2ePort: number } {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  let e2ePort = portOverride ?? 4200;
  const serveTargetOptions = readTargetDefaultsForTarget(
    'serve',
    nxJson.targetDefaults
  )?.options;

  if (serveTargetOptions?.port || serveTargetOptions?.env?.PORT) {
    e2ePort = serveTargetOptions.port || serveTargetOptions.env.PORT;
  }

  const pm = getPackageManagerCommand();
  return {
    e2eCiBaseUrl: `http://localhost:${e2ePort}`,
    e2eCiWebServerCommand: `${pm.exec} nx run ${projectName}:serve-static`,
    e2eWebServerCommand: `${pm.exec} nx run ${projectName}:serve`,
    e2eWebServerAddress: `http://localhost:${e2ePort}`,
    e2eDevServerTarget: `${projectName}:serve`,
    e2ePort,
  };
}
