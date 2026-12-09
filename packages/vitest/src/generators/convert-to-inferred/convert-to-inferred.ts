import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import {
  formatFiles,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit/generators';
import {
  convertWithUninferredTargetsRewritten,
  mappedConfigFileName,
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
  readResolvedTarget,
} from '@nx/devkit/internals/generators';
import { createNodesV2, VitestPluginOptions } from '../../plugins/plugin';
import {
  vitestConfigRewrite,
  vitestMappableConfig,
} from './lib/rewrite-uninferred-targets';
import { testPostTargetTransformer } from './lib/test-post-target-transformer';
import { assertSupportedVitestVersion } from '../../utils/assert-supported-vitest-version';

interface Schema {
  project?: string;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedVitestVersion(tree);

  const projectGraph = await createProjectGraphAsync();

  await convertWithUninferredTargetsRewritten(
    tree,
    vitestConfigRewrite,
    async () => {
      const migratedProjects =
        await migrateProjectExecutorsToPlugin<VitestPluginOptions>(
          tree,
          projectGraph,
          '@nx/vitest',
          createNodesV2,
          { testTargetName: 'test' },
          [
            {
              executors: vitestConfigRewrite.executors,
              postTargetTransformer: testPostTargetTransformer,
              // The executor ran once unless asked to watch, from the
              // workspace root. Set per target, not as a default, so a
              // watch-mode registration is not reused.
              targetPluginOptionMapper: (targetName, project) => {
                const runOptions =
                  project.root === '.'
                    ? { testMode: 'run' as const }
                    : {
                        testMode: 'run' as const,
                        cwd: 'workspaceRoot' as const,
                      };
                const projectName = project.name;
                if (!projectName) {
                  throw new Error(
                    `The project at ${project.root} has no name.`
                  );
                }
                const fileName = mappedConfigFileName(
                  tree,
                  readResolvedTarget(tree, projectName, targetName),
                  readProjectConfiguration(tree, projectName),
                  targetName,
                  vitestMappableConfig
                );
                return fileName
                  ? {
                      configFiles: { [fileName]: targetName },
                      ...runOptions,
                    }
                  : { testTargetName: targetName, ...runOptions };
              },
            },
          ],
          options.project
        );

      if (migratedProjects.size === 0) {
        throw new NoTargetsToMigrateError();
      }
    },
    options.project
  );

  if (!options.skipFormat) {
    await formatFiles(tree);
  }
}

export default convertToInferred;
