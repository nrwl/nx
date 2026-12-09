import {
  getE2EWebServerInfo,
  readTargetDefaultsForTarget,
} from '@nx/devkit/internals/generators';
import { type PackageJson } from '@nx/devkit/internals/utils';
import {
  addProjectConfiguration,
  ensurePackage,
  readNxJson,
  Tree,
  GeneratorCallback,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { webStaticServeGenerator } from '@nx/web';
import { nxVersion } from '../../../utils/versions';
import { NormalizedSchema } from './normalize-options';

export async function addE2e(
  host: Tree,
  options: NormalizedSchema
): Promise<GeneratorCallback> {
  const nxJson = readNxJson(host);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  const hasPlugin = nxJson.plugins?.some((p) =>
    typeof p === 'string'
      ? p === '@nx/next/plugin'
      : p.plugin === '@nx/next/plugin'
  );

  const e2eWebServerInfo = await getNextE2EWebServerInfo(
    host,
    options.projectName,
    joinPathFragments(options.appProjectRoot, 'next.config.js')
  );

  if (options.e2eTestRunner === 'cypress') {
    const { configurationGenerator } = ensurePackage<
      typeof import('@nx/cypress')
    >('@nx/cypress', nxVersion);

    if (!hasPlugin) {
      await webStaticServeGenerator(host, {
        buildTarget: `${options.projectName}:build`,
        outputPath: `${options.outputPath}/out`,
        targetName: 'serve-static',
        spa: true,
      });
    }

    const packageJson: PackageJson = {
      name: options.e2eProjectName,
      version: '0.0.1',
      private: true,
    };

    if (!options.useProjectJson) {
      packageJson.nx = {
        implicitDependencies: [options.projectName],
      };
    } else {
      addProjectConfiguration(host, options.e2eProjectName, {
        root: options.e2eProjectRoot,
        projectType: 'application',
        sourceRoot: joinPathFragments(options.e2eProjectRoot, 'src'),
        targets: {},
        tags: [],
        implicitDependencies: [options.projectName],
      });
    }

    if (!options.useProjectJson || options.isTsSolutionSetup) {
      writeJson(
        host,
        joinPathFragments(options.e2eProjectRoot, 'package.json'),
        packageJson
      );
    }

    const e2eTask = await configurationGenerator(host, {
      ...options,
      project: options.e2eProjectName,
      directory: 'src',
      skipFormat: true,
      devServerTarget: e2eWebServerInfo.e2eDevServerTarget,
      baseUrl: e2eWebServerInfo.e2eWebServerAddress,
      jsx: true,
      webServerCommands: {
        default: e2eWebServerInfo.e2eWebServerCommand,
      },
      ciWebServerCommand: e2eWebServerInfo.e2eCiWebServerCommand,
      ciBaseUrl: e2eWebServerInfo.e2eCiBaseUrl,
    });

    return e2eTask;
  } else if (options.e2eTestRunner === 'playwright') {
    const { configurationGenerator } = ensurePackage<
      typeof import('@nx/playwright')
    >('@nx/playwright', nxVersion);

    const packageJson: PackageJson = {
      name: options.e2eProjectName,
      version: '0.0.1',
      private: true,
    };

    if (!options.useProjectJson) {
      packageJson.nx = {
        implicitDependencies: [options.projectName],
      };
    } else {
      addProjectConfiguration(host, options.e2eProjectName, {
        root: options.e2eProjectRoot,
        projectType: 'application',
        sourceRoot: joinPathFragments(options.e2eProjectRoot, 'src'),
        targets: {},
        tags: [],
        implicitDependencies: [options.projectName],
      });
    }

    if (!options.useProjectJson || options.isTsSolutionSetup) {
      writeJson(
        host,
        joinPathFragments(options.e2eProjectRoot, 'package.json'),
        packageJson
      );
    }

    const e2eTask = await configurationGenerator(host, {
      rootProject: options.rootProject,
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
    });

    return e2eTask;
  }
  return () => {};
}

async function getNextE2EWebServerInfo(
  tree: Tree,
  projectName: string,
  configFilePath: string
) {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  let e2ePort = 3000;

  const defaultServeTarget = 'dev';
  const serveTargetOptions = readTargetDefaultsForTarget(
    defaultServeTarget,
    nxJson.targetDefaults
  )?.options;

  if (serveTargetOptions?.port) {
    e2ePort = serveTargetOptions.port;
  }

  return getE2EWebServerInfo(
    tree,
    projectName,
    {
      plugin: '@nx/next/plugin',
      serveTargetName: 'devTargetName',
      serveStaticTargetName: 'startTargetName',
      configFilePath,
    },
    {
      defaultServeTargetName: defaultServeTarget,
      defaultServeStaticTargetName: 'start',
      defaultE2EWebServerAddress: `http://127.0.0.1:${e2ePort}`,
      defaultE2ECiBaseUrl: `http://localhost:${e2ePort}`,
      defaultE2EPort: e2ePort,
    }
  );
}
