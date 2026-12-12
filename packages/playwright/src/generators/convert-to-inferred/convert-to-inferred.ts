import {
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
} from '@nx/devkit/internals/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { formatFiles, type Tree } from '@nx/devkit/generators';
import { names } from '@nx/devkit/utils';
import { type TargetConfiguration } from '@nx/devkit/workspace';
import { createNodesV2, PlaywrightPluginOptions } from '../../plugins/plugin';
import { assertSupportedPlaywrightVersion } from '../../utils/assert-supported-playwright-version';

interface Schema {
  project?: string;
  all?: boolean;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedPlaywrightVersion(tree);

  const projectGraph = await createProjectGraphAsync();
  const migratedProjects =
    await migrateProjectExecutorsToPlugin<PlaywrightPluginOptions>(
      tree,
      projectGraph,
      '@nx/playwright/plugin',
      createNodesV2,
      { targetName: 'e2e', ciTargetName: 'e2e-ci' },
      [
        {
          executors: ['@nx/playwright:playwright'],
          postTargetTransformer,
          targetPluginOptionMapper: (targetName) => ({ targetName }),
        },
      ],
      options.project
    );

  if (migratedProjects.size === 0) {
    throw new NoTargetsToMigrateError();
  }

  if (!options.skipFormat) {
    await formatFiles(tree);
  }
}

function postTargetTransformer(
  target: TargetConfiguration
): TargetConfiguration {
  if (target.options) {
    if (target.options?.config) {
      delete target.options.config;
    }

    handleRenameOfProperties(target.options);
  }

  if (target.configurations) {
    for (const configurationName in target.configurations) {
      const configuration = target.configurations[configurationName];
      handleRenameOfProperties(configuration);
    }
  }

  return target;
}

function handleRenameOfProperties(options: Record<string, unknown>) {
  for (const [key, value] of Object.entries(options)) {
    const newKeyName = names(key).fileName;
    delete options[key];
    options[newKeyName] = value;
  }
}

export default convertToInferred;
