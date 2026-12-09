import {
  addDependenciesToPackageJson,
  readProjectConfiguration,
  updateProjectConfiguration,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { nxVersion } from '../../../utils/versions';
import type { NormalizedSchema } from './normalized-schema';

export function addServeStaticTarget(
  tree: Tree,
  options: NormalizedSchema,
  port: number | undefined
) {
  addFileServerTarget(tree, options, 'serve-static', port);
}

function addFileServerTarget(
  tree: Tree,
  options: NormalizedSchema,
  targetName: string,
  e2ePort: number | undefined
) {
  if (!options.skipPackageJson) {
    addDependenciesToPackageJson(tree, {}, { '@nx/web': nxVersion });
  }

  const isUsingApplicationBuilder = options.bundler === 'esbuild';

  const projectConfig = readProjectConfiguration(tree, options.name);
  projectConfig.targets ??= {};
  projectConfig.targets[targetName] = {
    continuous: true,
    readyWhen: { signal: true },
    dependsOn: ['build'],
    executor: '@nx/web:file-server',
    options: {
      buildTarget: `${options.name}:build`,
      port: e2ePort,
      staticFilePath: isUsingApplicationBuilder
        ? joinPathFragments(options.outputPath, 'browser')
        : undefined,
      spa: true,
    },
  };
  updateProjectConfiguration(tree, options.name, projectConfig);
}
