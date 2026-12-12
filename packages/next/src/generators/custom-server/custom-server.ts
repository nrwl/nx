import { joinPathFragments, logger, offsetFromRoot } from '@nx/devkit/utils';
import {
  Tree,
  updateJson,
  generateFiles,
  readProjectConfiguration,
  updateProjectConfiguration,
  readNxJson,
  updateNxJson,
} from '@nx/devkit/generators';
import { upsertTargetDefault } from '@nx/devkit/internals/generators';
import { CustomServerSchema } from './schema';
import { join } from 'path';
import { configureForSwc } from '../../utils/add-swc-to-custom-server';
import { isUsingTsSolutionSetup } from '@nx/js/internal';
import { assertSupportedNextVersion } from '../../utils/assert-supported-next-version';

/** @deprecated Next.js discourages custom servers. Write your own server following the Next.js custom server guide instead. It will be removed in Nx v25. */
export async function customServerGenerator(
  host: Tree,
  options: CustomServerSchema
) {
  assertSupportedNextVersion(host);
  const project = readProjectConfiguration(host, options.project);
  const swcServerName = '.server.swcrc';

  const nxJson = readNxJson(host);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  const hasPlugin = nxJson.plugins?.some((p) =>
    typeof p === 'string'
      ? p === '@nx/next/plugin'
      : p.plugin === '@nx/next/plugin'
  );

  if (!hasPlugin) {
    logger.error(
      `The "@nx/next/plugin" plugin is not registered in nx.json. Did you generate ${options.project} with "nx g @nx/next:app"?`
    );
    return;
  }

  // In Nx 18 next artifacts are inside the project root .next/ & dist/ (for custom server)
  const outputPath = `dist/${project.root}-server`;
  const root = project.root;

  if (
    project.targets?.['build-custom-server'] ||
    project.targets?.['serve-custom-server']
  ) {
    logger.warn(
      `Project ${options.project} has custom server targets already: build-custom-server, serve-custom-server. Remove these targets from project and try again.`
    );
    return;
  }

  // In Nx 18 next artifacts are inside the project root .next/ & dist/ (for custom server)
  // So we need ensure the mapping is correct from dist to the project root
  const projectPathFromDist = `../../${offsetFromRoot(project.root)}${project.root}`;

  const offset = offsetFromRoot(project.root);
  const isTsSolution = isUsingTsSolutionSetup(host);

  generateFiles(host, join(__dirname, 'files'), project.root, {
    ...options,
    projectPathFromDist,
    offsetFromRoot: offset,
    projectRoot: project.root,
    baseTsConfigPath: isTsSolution
      ? joinPathFragments(offset, 'tsconfig.base.json')
      : './tsconfig.json',
    tmpl: '',
  });

  project.targets ??= {};
  project.targets['build'] = {
    dependsOn: ['^build', 'build-custom-server'],
  };

  project.targets['build-custom-server'] = {
    executor: options.compiler === 'tsc' ? '@nx/js:tsc' : '@nx/js:swc',
    defaultConfiguration: 'production',
    options: {
      outputPath,
      main: `${root}/server/main.ts`,
      tsConfig: `${root}/tsconfig.server.json`,
      clean: false,
      assets: [],
      ...(options.compiler === 'tsc'
        ? {}
        : { swcrc: `${root}/${swcServerName}` }),
    },
    configurations: {
      development: {},
      production: {},
    },
  };

  project.targets['serve-custom-server'] = {
    continuous: true,
    executor: '@nx/js:node',
    // The server template calls emitReadySignal once it listens
    readyWhen: { signal: true },
    defaultConfiguration: 'production',
    options: {
      buildTarget: `${options.project}:build-custom-server`,
    },
    configurations: {
      development: {
        buildTarget: `${options.project}:build-custom-server:development`,
      },
      production: {
        buildTarget: `${options.project}:build-custom-server:production`,
      },
    },
  };

  updateProjectConfiguration(host, options.project, project);

  updateJson(host, 'nx.json', (json) => {
    if (
      !json.tasksRunnerOptions?.default?.options?.cacheableOperations?.includes(
        'build-custom-server'
      ) &&
      json.tasksRunnerOptions?.default?.options?.cacheableOperations
    ) {
      json.tasksRunnerOptions.default.options.cacheableOperations.push(
        'build-custom-server'
      );
    }
    return json;
  });

  const updatedNxJson = readNxJson(host) ?? {};
  upsertTargetDefault(host, updatedNxJson, {
    target: 'build-custom-server',
    cache: true,
  });
  updateNxJson(host, updatedNxJson);

  if (options.compiler === 'swc') {
    // Update app swc to exlude server files
    updateJson(host, join(project.root, '.swcrc'), (json) => {
      json.exclude = [...(json.exclude ?? []), 'server/**'];
      return json;
    });
    return configureForSwc(host, project.root, swcServerName, ['src/**/*']);
  }
}
