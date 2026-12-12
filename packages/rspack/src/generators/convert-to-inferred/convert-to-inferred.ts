import {
  AggregatedLog,
  migrateProjectExecutorsToPlugin,
  NoTargetsToMigrateError,
} from '@nx/devkit/internals/generators';
import { tsquery } from '@nx/devkit/internals/utils';
import {
  addDependenciesToPackageJson,
  formatFiles,
  type Tree,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { type ProjectConfiguration } from '@nx/devkit/workspace';
import { logger as devkitLogger } from '@nx/devkit/utils';
import type * as ts from 'typescript';
import { createNodes, type RspackPluginOptions } from '../../plugins/plugin';
import { rspackCoreVersion } from '../../utils/versions';
import {
  buildPostTargetTransformerFactory,
  servePostTargetTransformerFactory,
  type MigrationContext,
} from './utils';
import { assertSupportedRspackVersion } from '../../utils/assert-supported-rspack-version';

interface Schema {
  project?: string;
  skipFormat?: boolean;
}

export async function convertToInferred(tree: Tree, options: Schema) {
  assertSupportedRspackVersion(tree);

  const projectGraph = await createProjectGraphAsync();
  const migrationContext: MigrationContext = {
    logger: new AggregatedLog(),
    projectGraph,
    workspaceRoot: tree.root,
  };

  const logger = createCollectingLogger();

  const migratedProjects =
    await migrateProjectExecutorsToPlugin<RspackPluginOptions>(
      tree,
      projectGraph,
      '@nx/rspack/plugin',
      createNodes,
      {
        buildTargetName: 'build',
        previewTargetName: 'preview',
        serveStaticTargetName: 'serve-static',
        serveTargetName: 'serve',
      },
      [
        {
          executors: ['@nx/rspack:rspack', '@nrwl/rspack:rspack'],
          postTargetTransformer:
            buildPostTargetTransformerFactory(migrationContext),
          targetPluginOptionMapper: (target) => ({ buildTargetName: target }),
          skipProjectFilter: skipProjectFilterFactory(tree),
        },
        {
          executors: ['@nx/rspack:dev-server', '@nrwl/rspack:dev-server'],
          postTargetTransformer:
            servePostTargetTransformerFactory(migrationContext),
          targetPluginOptionMapper: (target) => ({ serveTargetName: target }),
          skipProjectFilter: skipProjectFilterFactory(tree),
        },
      ],
      options.project,
      logger
    );

  if (migratedProjects.size === 0) {
    const convertMessage = [...logger.loggedMessages.values()]
      .flat()
      .find((v) => v.includes('@nx/rspack:convert-config-to-rspack-plugin'));

    if (convertMessage) {
      logger.flushLogs((message) => !convertMessage.includes(message));
      throw new Error(convertMessage);
    } else {
      logger.flushLogs();
      throw new NoTargetsToMigrateError();
    }
  } else {
    logger.flushLogs();
  }

  const installCallback = addDependenciesToPackageJson(
    tree,
    {},
    {
      '@rspack/core': rspackCoreVersion,
      // The inferred plugin's targets run the `rspack` CLI. Since
      // @rspack/cli is an optional peer dependency of @nx/rspack, install
      // it explicitly so the converted targets can execute.
      '@rspack/cli': rspackCoreVersion,
    },
    undefined,
    true
  );

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  // Flushed now rather than in the callback so remove-deprecated-executors, which
  // skips the install callback, still prints these.
  migrationContext.logger.flushLogs();

  return installCallback;
}

function skipProjectFilterFactory(tree: Tree) {
  return function skipProjectFilter(
    projectConfiguration: ProjectConfiguration
  ): false | string {
    const buildTarget = Object.values(projectConfiguration.targets ?? {}).find(
      (target) =>
        target.executor === '@nx/rspack:rspack' ||
        target.executor === '@nrwl/rspack:rspack'
    );
    if (!buildTarget) {
      throw new Error(
        `No @nx/rspack:rspack target found in ${projectConfiguration.root}.`
      );
    }
    const rspackConfigPath = buildTarget.options.rspackConfig;
    if (!rspackConfigPath) {
      return `The rspack config path is missing in the project configuration (${projectConfiguration.root}).`;
    }

    const rspackConfigSource = tree.read(rspackConfigPath, 'utf-8');
    if (rspackConfigSource === null) {
      throw new Error(`Cannot read ${rspackConfigPath}`);
    }
    const sourceFile = tsquery.ast(rspackConfigSource);

    const composePluginsSelector =
      'CallExpression:has(Identifier[name=composePlugins])';
    const composePlugins = tsquery.query<ts.CallExpression>(
      sourceFile,
      composePluginsSelector
    )[0];

    if (composePlugins) {
      return `The rspack config (${rspackConfigPath}) can only work with the  "@nx/rspack:rspack" executor. Run the "@nx/rspack:convert-config-to-rspack-plugin" generator first.`;
    }

    const nxAppRspackPluginSelector =
      'PropertyAssignment:has(Identifier[name=plugins]) NewExpression:has(Identifier[name=NxAppRspackPlugin])';
    const nxAppRspackPlugin = tsquery.query<ts.NewExpression>(
      sourceFile,
      nxAppRspackPluginSelector
    )[0];

    if (!nxAppRspackPlugin) {
      return `No "NxAppRspackPlugin" found in the rspack config (${rspackConfigPath}). Its usage is required for the migration to work.`;
    }

    return false;
  };
}

export function createCollectingLogger(): typeof devkitLogger & {
  loggedMessages: Map<string, string[]>;
  flushLogs: (filter?: (message: string) => boolean) => void;
} {
  const loggedMessages = new Map<string, string[]>();

  const flushLogs = (filter?: (message: string) => boolean) => {
    loggedMessages.forEach((messages, method) => {
      messages.forEach((message) => {
        if (!filter || filter(message)) {
          if (!isLoggerMethod(method)) {
            throw new TypeError(`logger.${method} is not a function`);
          }
          devkitLogger[method](message);
        }
      });
    });
  };

  return new Proxy(
    { ...devkitLogger, loggedMessages, flushLogs },
    {
      get(target, property) {
        const originalMethod = Reflect.get(target, property);

        if (typeof originalMethod === 'function') {
          return (...args: unknown[]) => {
            const message = args.join(' ');
            const propertyString = String(property);
            if (!loggedMessages.has(message)) {
              loggedMessages.set(propertyString, []);
            }
            const messages = loggedMessages.get(propertyString);
            if (!messages) {
              throw new TypeError(
                `No messages collected for logger.${propertyString}`
              );
            }
            messages.push(message);
          };
        }

        return originalMethod;
      },
    }
  );
}

function isLoggerMethod(method: string): method is keyof typeof devkitLogger {
  return method in devkitLogger;
}
