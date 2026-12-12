import type { TargetConfiguration } from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import { ensureTypescript, tsquery } from '@nx/devkit/internals/utils';
import { printNodeUpdate, type TypescriptAst } from '@nx/devkit/internals/js';
import {
  processTargetOutputs,
  toProjectRelativePath,
} from '@nx/devkit/internals/generators';
import type {
  CallExpression,
  NewExpression,
  ObjectLiteralExpression,
  SourceFile,
  VariableStatement,
} from 'typescript';
import type { RspackExecutorSchema } from '../../../executors/rspack/schema';
import type {
  AdditionalEntryPoint,
  NxAppRspackPluginOptions,
} from '../../../plugins/utils/models';
import {
  hasMigratedConfigValues,
  toPropertyAssignment,
  toPropertyName,
} from './ast';
import type { MigrationContext, TransformerContext } from './types';

let ts: TypescriptAst;

export function buildPostTargetTransformerFactory(
  migrationContext: MigrationContext
) {
  return function buildPostTargetTransformer(
    target: TargetConfiguration,
    tree: Tree,
    projectDetails: { projectName: string; root: string },
    inferredTarget: TargetConfiguration
  ): TargetConfiguration {
    const context: TransformerContext = {
      ...migrationContext,
      projectName: projectDetails.projectName,
      projectRoot: projectDetails.root,
    };

    // outputPath moves into the config, where `{options.outputPath}` can't resolve.
    const outputPath = target.options?.outputPath;
    if (target.outputs && typeof outputPath === 'string') {
      target.outputs = target.outputs.map((output) =>
        output.startsWith('{options.outputPath}')
          ? output.replace(
              '{options.outputPath}',
              `{workspaceRoot}/${outputPath}`
            )
          : output.replace('{options.outputPath}', outputPath)
      );
    }

    const { pluginOptions, rspackConfigPath } = processOptions(target, context);

    updateRspackConfig(tree, rspackConfigPath, pluginOptions);

    if (target.outputs) {
      processTargetOutputs(target, [], inferredTarget, {
        projectName: projectDetails.projectName,
        projectRoot: projectDetails.root,
      });
    }

    return target;
  };
}

type ExtractedOptions = {
  default: NxAppRspackPluginOptions;
  [configName: string]: NxAppRspackPluginOptions;
};

function processOptions(
  target: TargetConfiguration<RspackExecutorSchema>,
  context: TransformerContext
): {
  pluginOptions: ExtractedOptions;
  rspackConfigPath: string;
} {
  const options = target.options;
  const rspackConfig = options?.rspackConfig;
  if (!options || !rspackConfig) {
    throw new Error(
      `The "rspackConfig" option is missing for project ${context.projectName}.`
    );
  }
  delete options.rspackConfig;

  const pluginOptions: ExtractedOptions = {
    default: extractPluginOptions(options, context),
  };

  if (target.configurations && Object.keys(target.configurations).length) {
    for (const [configName, config] of Object.entries(target.configurations)) {
      pluginOptions[configName] = extractPluginOptions(
        config,
        context,
        configName
      );
    }
  }

  return { pluginOptions, rspackConfigPath: rspackConfig };
}

const pathOptions = new Set([
  'index',
  'main',
  'outputPath',
  'polyfills',
  'postcssConfig',
  'tsConfig',
]);
const assetsOptions = new Set(['assets', 'scripts', 'styles']);

function extractPluginOptions(
  options: RspackExecutorSchema,
  context: TransformerContext,
  configName?: string
): NxAppRspackPluginOptions {
  const pluginOptions: NxAppRspackPluginOptions & Record<string, unknown> = {};

  for (const [key, value] of Object.entries(options)) {
    if (pathOptions.has(key)) {
      pluginOptions[key] = toProjectRelativePath(value, context.projectRoot);
      Reflect.deleteProperty(options, key);
    } else if (assetsOptions.has(key)) {
      pluginOptions[key] = value.map((asset: string | { input: string }) => {
        if (typeof asset === 'string') {
          return toProjectRelativePath(asset, context.projectRoot);
        }

        asset.input = toProjectRelativePath(asset.input, context.projectRoot);
        return asset;
      });
      Reflect.deleteProperty(options, key);
    } else if (key === 'fileReplacements') {
      pluginOptions.fileReplacements = value.map(
        (replacement: { replace: string; with: string }) => ({
          replace: toProjectRelativePath(
            replacement.replace,
            context.projectRoot
          ),
          with: toProjectRelativePath(replacement.with, context.projectRoot),
        })
      );
      delete options.fileReplacements;
    } else if (key === 'additionalEntryPoints') {
      pluginOptions.additionalEntryPoints = value.map(
        (entryPoint: AdditionalEntryPoint) => {
          entryPoint.entryPath = toProjectRelativePath(
            entryPoint.entryPath,
            context.projectRoot
          );
          return entryPoint;
        }
      );
      delete options.additionalEntryPoints;
    } else if (key === 'memoryLimit') {
      pluginOptions.memoryLimit = value;
      const serveMemoryLimit = getMemoryLimitFromServeTarget(
        context,
        configName
      );
      if (serveMemoryLimit) {
        pluginOptions.memoryLimit = Math.max(serveMemoryLimit, value);
        context.logger.addLog({
          executorName: '@nx/rspack:rspack',
          log: `The "memoryLimit" option was set in both the serve and build configurations. The migration set the higher value to the build configuration and removed the option from the serve configuration.`,
          project: context.projectName,
        });
      }
      delete options.memoryLimit;
    } else if (key === 'standardRspackConfigFunction') {
      delete options.standardRspackConfigFunction;
    } else if (key === 'transformers') {
      context.logger.addLog({
        executorName: '@nx/rspack:rspack',
        log: `The "transformers" option was removed because Rspack compiles TypeScript with "builtin:swc-loader", which cannot run TypeScript transformer plugins. It never had an effect on the build.`,
        project: context.projectName,
      });
      delete options.transformers;
    } else {
      pluginOptions[key] = value;
      Reflect.deleteProperty(options, key);
    }
  }

  return pluginOptions;
}

function updateRspackConfig(
  tree: Tree,
  rspackConfig: string,
  pluginOptions: ExtractedOptions
): void {
  const readSources = () => {
    const text = tree.read(rspackConfig, 'utf-8');
    if (text === null) {
      throw new Error(`Cannot read ${rspackConfig}`);
    }
    return { text, sourceFile: tsquery.ast(text) };
  };
  let { text: rspackConfigText, sourceFile } = readSources();

  // A target kept on its executor is converted again on rerun, and its options
  // are already in the config.
  if (hasMigratedConfigValues(sourceFile, 'build')) {
    return;
  }

  setOptionsInRspackConfig(
    tree,
    rspackConfigText,
    sourceFile,
    rspackConfig,
    pluginOptions
  );
  ({ text: rspackConfigText, sourceFile } = readSources());

  setOptionsInNxRspackPlugin(tree, rspackConfigText, sourceFile, rspackConfig);
  ({ text: rspackConfigText, sourceFile } = readSources());

  setOptionsInLegacyNxPlugin(tree, rspackConfigText, sourceFile, rspackConfig);
}

function setOptionsInRspackConfig(
  tree: Tree,
  text: string,
  sourceFile: SourceFile,
  rspackConfig: string,
  pluginOptions: ExtractedOptions
): void {
  ts ??= ensureTypescript();
  const { default: defaultOptions, ...configurationOptions } = pluginOptions;

  const optionsSelector =
    'VariableStatement:has(VariableDeclaration:has(Identifier[name=options]))';
  let optionsVariable = tsquery.query<VariableStatement>(
    sourceFile,
    optionsSelector
  )[0];

  if (!optionsVariable) {
    const plugin = tsquery.query<NewExpression>(
      sourceFile,
      'NewExpression:has(Identifier[name=NxAppRspackPlugin])'
    )[0];
    const argument = plugin.arguments?.[0];
    if (argument && !ts.isObjectLiteralExpression(argument)) {
      throw new Error(
        'Move NxAppRspackPlugin options into an object literal before converting this config.'
      );
    }
    text = `const options = ${argument?.getText(sourceFile) ?? '{}'};\n${text}`;
    sourceFile = tsquery.ast(text);
    optionsVariable = tsquery.query<VariableStatement>(
      sourceFile,
      optionsSelector
    )[0];
  }

  let defaultOptionsObject: ObjectLiteralExpression;
  const optionsObject = tsquery.query<ObjectLiteralExpression>(
    optionsVariable,
    'ObjectLiteralExpression'
  )[0];
  if (optionsObject.properties.length === 0) {
    defaultOptionsObject = ts.factory.updateObjectLiteralExpression(
      optionsObject,
      Object.entries(defaultOptions).map(([key, value]) =>
        toPropertyAssignment(key, value)
      )
    );
  } else {
    // filter out the default options that are already in the options object
    // the existing options override the options from the project.json file
    const filteredDefaultOptions = Object.entries(defaultOptions).filter(
      ([key]) =>
        !optionsObject.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === key
        )
    );
    defaultOptionsObject = ts.factory.updateObjectLiteralExpression(
      optionsObject,
      [
        ...optionsObject.properties,
        ...filteredDefaultOptions.map(([key, value]) =>
          toPropertyAssignment(key, value)
        ),
      ]
    );
  }

  /**
   * const configValues = {
   *  build: {
   *   default: { ... },
   *   configuration1: { ... },
   *   configuration2: { ... },
   * }
   */
  const configValuesVariable = ts.factory.createVariableStatement(
    undefined,
    ts.factory.createVariableDeclarationList(
      [
        ts.factory.createVariableDeclaration(
          'configValues',
          undefined,
          undefined,
          ts.factory.createObjectLiteralExpression(
            [
              ts.factory.createPropertyAssignment(
                'build',
                ts.factory.createObjectLiteralExpression([
                  ts.factory.createPropertyAssignment(
                    'default',
                    defaultOptionsObject
                  ),
                  ...(configurationOptions
                    ? Object.entries(configurationOptions).map(([key, value]) =>
                        ts.factory.createPropertyAssignment(
                          toPropertyName(key),
                          ts.factory.createObjectLiteralExpression(
                            Object.entries(value).map(([key, value]) =>
                              toPropertyAssignment(key, value)
                            )
                          )
                        )
                      )
                    : []),
                ])
              ),
            ],
            true
          )
        ),
      ],
      ts.NodeFlags.Const
    )
  );

  text = `${text.slice(0, optionsVariable.getStart())}
    // These options were migrated by @nx/rspack:convert-to-inferred from
    // the project.json file and merged with the options in this file
    ${printNodeUpdate(optionsVariable, configValuesVariable, rspackConfig)}

    // Determine the correct configValue to use based on the configuration
    const configuration = process.env.NX_TASK_TARGET_CONFIGURATION || 'default';

    const buildOptions = {
      ...configValues.build.default,
      ...configValues.build[configuration],
    };${text.slice(optionsVariable.getEnd())}`;

  // These are comments written by the `convert-config-to-rspack-plugin` that are no longer needed
  text = text
    .replace(
      `// This file was migrated using @nx/rspack:convert-config-to-rspack-plugin from your './rspack.config.old.js'`,
      ''
    )
    .replace(
      '// Please check that the options here are correct as they were moved from the old rspack.config.js to this file.',
      ''
    );

  tree.write(rspackConfig, text);
}

function setOptionsInNxRspackPlugin(
  tree: Tree,
  text: string,
  sourceFile: SourceFile,
  rspackConfig: string
): void {
  ts ??= ensureTypescript();
  const nxAppRspackPluginSelector =
    'PropertyAssignment:has(Identifier[name=plugins]) NewExpression:has(Identifier[name=NxAppRspackPlugin])';
  const nxAppRspackPlugin = tsquery.query<NewExpression>(
    sourceFile,
    nxAppRspackPluginSelector
  )[0];

  // the NxAppRspackPlugin must exists, otherwise, the migration doesn't run and we wouldn't reach this point
  const updatedNxAppRspackPlugin = ts.factory.updateNewExpression(
    nxAppRspackPlugin,
    nxAppRspackPlugin.expression,
    undefined,
    [ts.factory.createIdentifier('buildOptions')]
  );

  text = `${text.slice(0, nxAppRspackPlugin.getStart())}${printNodeUpdate(
    nxAppRspackPlugin,
    updatedNxAppRspackPlugin,
    rspackConfig
  )}${text.slice(nxAppRspackPlugin.getEnd())}`;

  tree.write(rspackConfig, text);
}

function setOptionsInLegacyNxPlugin(
  tree: Tree,
  text: string,
  sourceFile: SourceFile,
  rspackConfig: string
): void {
  ts ??= ensureTypescript();
  const legacyNxPluginSelector =
    'AwaitExpression CallExpression:has(Identifier[name=useLegacyNxPlugin])';
  const legacyNxPlugin = tsquery.query<CallExpression>(
    sourceFile,
    legacyNxPluginSelector
  )[0];

  if (!legacyNxPlugin) return;

  const updatedLegacyNxPlugin = ts.factory.updateCallExpression(
    legacyNxPlugin,
    legacyNxPlugin.expression,
    undefined,
    [legacyNxPlugin.arguments[0], ts.factory.createIdentifier('buildOptions')]
  );

  text = `${text.slice(0, legacyNxPlugin.getStart())}${printNodeUpdate(
    legacyNxPlugin,
    updatedLegacyNxPlugin,
    rspackConfig
  )}${text.slice(legacyNxPlugin.getEnd())}`;

  tree.write(rspackConfig, text);
}

function getMemoryLimitFromServeTarget(
  context: TransformerContext,
  configName: string | undefined
): number | undefined {
  const { targets } = context.projectGraph.nodes[context.projectName].data;

  const serveTarget = Object.values(targets ?? {}).find(
    (target) =>
      target.executor === '@nx/rspack:dev-server' ||
      target.executor === '@nrwl/web:dev-server'
  );

  if (!serveTarget) {
    return undefined;
  }

  if (configName && serveTarget.configurations?.[configName]) {
    return (
      serveTarget.configurations[configName].options?.memoryLimit ??
      serveTarget.options?.memoryLimit
    );
  }

  return serveTarget.options?.memoryLimit;
}
