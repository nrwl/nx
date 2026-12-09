import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { formatFiles, type Tree } from '@nx/devkit/generators';
import {
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
  AggregatedLog,
} from '@nx/devkit/internals/generators';
import { createNodesV2, VitePluginOptions } from '../../plugins/plugin';
import { buildPostTargetTransformer } from './lib/build-post-target-transformer';
import { servePostTargetTransformer } from './lib/serve-post-target-transformer';
import { previewPostTargetTransformer } from './lib/preview-post-target-transformer';
import { assertSupportedViteVersion } from '../../utils/assert-supported-vite-version';

interface Schema {
  project?: string;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedViteVersion(tree);

  const projectGraph = await createProjectGraphAsync();
  const migrationLogs = new AggregatedLog();

  const migratedProjects =
    await migrateProjectExecutorsToPlugin<VitePluginOptions>(
      tree,
      projectGraph,
      '@nx/vite/plugin',
      createNodesV2,
      {
        buildTargetName: 'build',
        serveTargetName: 'serve',
        previewTargetName: 'preview',
        serveStaticTargetName: 'serve-static',
      },
      [
        {
          executors: ['@nx/vite:build'],
          postTargetTransformer: buildPostTargetTransformer,
          targetPluginOptionMapper: (target) => ({ buildTargetName: target }),
        },
        {
          executors: ['@nx/vite:dev-server'],
          postTargetTransformer: servePostTargetTransformer(migrationLogs),
          targetPluginOptionMapper: (target) => ({ serveTargetName: target }),
        },
        {
          executors: ['@nx/vite:preview-server'],
          postTargetTransformer: previewPostTargetTransformer(migrationLogs),
          targetPluginOptionMapper: (target) => ({ previewTargetName: target }),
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

  return () => {
    migrationLogs.flushLogs();
  };
}

export default convertToInferred;
