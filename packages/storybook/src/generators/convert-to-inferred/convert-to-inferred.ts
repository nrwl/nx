import {
  AggregatedLog,
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
} from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  type Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { buildPostTargetTransformer } from './lib/build-post-target-transformer';
import { servePostTargetTransformer } from './lib/serve-post-target-transformer';
import { createNodesV2 } from '../../plugins/plugin';
import { getStorybookVersionToInstall } from '../../utils/utilities';
import { assertSupportedStorybookVersion } from '../../utils/assert-supported-storybook-version';

interface Schema {
  project?: string;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedStorybookVersion(tree);

  const projectGraph = await createProjectGraphAsync();
  const migrationLogs = new AggregatedLog();
  const migratedProjects = await migrateProjectExecutorsToPlugin(
    tree,
    projectGraph,
    '@nx/storybook/plugin',
    createNodesV2,
    {
      buildStorybookTargetName: 'build-storybook',
      serveStorybookTargetName: 'storybook',
      staticStorybookTargetName: 'static-storybook',
      testStorybookTargetName: 'test-storybook',
    },
    [
      {
        executors: ['@nx/storybook:build'],
        postTargetTransformer: buildPostTargetTransformer(migrationLogs),
        targetPluginOptionMapper: (targetName) => ({
          buildStorybookTargetName: targetName,
        }),
      },
      {
        executors: ['@nx/storybook:storybook'],
        postTargetTransformer: servePostTargetTransformer(migrationLogs),
        targetPluginOptionMapper: (targetName) => ({
          serveStorybookTargetName: targetName,
        }),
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

  const installTask = addDependenciesToPackageJson(
    tree,
    {},
    { storybook: getStorybookVersionToInstall(tree) },
    undefined,
    true
  );

  // Flushed now rather than in the callback so remove-deprecated-executors, which
  // skips the install callback, still prints these.
  migrationLogs.flushLogs();

  return installTask;
}

export default convertToInferred;
