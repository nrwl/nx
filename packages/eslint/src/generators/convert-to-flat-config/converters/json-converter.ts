import { joinPathFragments, logger, names } from '@nx/devkit/utils';
import { Tree } from '@nx/devkit/generators';
import { ensureTypescript } from '@nx/devkit/internals/utils';
import { type TypescriptAst } from '@nx/devkit/internals/js';
import { ESLint } from 'eslint';
import type {
  Expression,
  PropertyAssignment,
  QuestionDotToken,
} from 'typescript';
import {
  addFlatCompatToFlatConfig,
  createNodeList,
  generateAst,
  generateFlatOverride,
  generateFlatPredefinedConfig,
  generatePluginExtendsElement,
  generateSpreadElement,
  stringifyNodeList,
} from '../../utils/flat-config/ast-utils';
import { getPluginImport } from '../../utils/eslint-file';
import { mapFilePath } from '../../utils/flat-config/path-utils';

let ts: TypescriptAst;

// Rewrites legacy `.eslintrc[.base][.json]`, `.eslintrc.{yaml,yml,js,cjs}` / `.eslintignore`
// filenames to their flat-config counterparts. Used for `extends` local paths, rule option
// values that embed these filenames, and, with `*` as the format, nx.json / project.json
// inputs that referenced them. Also accepts extensionless `.eslintrc`. A name that only ends in
// one, such as `shared.eslintrc.json`, is a file ESLint never loads by itself, so it keeps its name.
export function renameLegacyEslintrcFile(
  path: string,
  format: 'mjs' | 'cjs' | '*'
): string {
  return path
    .replace(
      /(^|.*[^\w-])\.eslintrc(\.base)?(\.json)?$/,
      `$1eslint$2.config.${format}`
    )
    .replace(
      /(^|.*[^\w-])\.eslintrc\.(ya?ml|c?js)$/,
      `$1eslint.config.${format}`
    )
    .replace(/(^|.*[^\w-])\.eslintignore$/, `$1eslint.config.${format}`);
}

// In flat config, `@nx/workspace/<rule>` is parsed as plugin `@nx/workspace`, rule `<rule>`.
// The `@nx` plugin already exposes workspace rules under both `workspace/<rule>` and `workspace-<rule>` keys.
// Rewriting to `@nx/workspace-<rule>` makes ESLint resolve them via the already-registered `@nx` plugin.
function renameLegacyWorkspaceRules(
  rules: Record<string, unknown>
): Record<string, unknown> {
  const renamed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rules)) {
    const newKey = key.startsWith('@nx/workspace/')
      ? '@nx/workspace-' + key.slice('@nx/workspace/'.length)
      : key;
    renamed[newKey] = value;
  }
  return renamed;
}

// Rewrites references to the legacy eslintrc / `.eslintignore` files that may appear
// inside rule option values (e.g. `@nx/dependency-checks`'s `ignoredFiles`) to point at the
// generated flat-config files instead. Without this, rule options keep pointing at files that
// no longer exist after the conversion.
function rewriteStaleEslintrcRefs(
  value: unknown,
  format: 'mjs' | 'cjs'
): unknown {
  if (typeof value === 'string') {
    return renameLegacyEslintrcFile(value, format);
  }
  if (Array.isArray(value)) {
    const mapped = value.map((v) => rewriteStaleEslintrcRefs(v, format));
    // Rewriting may collapse distinct strings (e.g. `.eslintrc.json` and
    // `.eslintrc.base.json`) into identical entries; dedupe string arrays.
    if (mapped.every((v) => typeof v === 'string')) {
      return Array.from(new Set(mapped as string[]));
    }
    return mapped;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteStaleEslintrcRefs(v, format);
    }
    return out;
  }
  return value;
}

function preprocessRules(
  rules: Record<string, unknown>,
  format: 'mjs' | 'cjs'
): ESLint.ConfigData['rules'] {
  return rewriteStaleEslintrcRefs(
    renameLegacyWorkspaceRules(rules),
    format
  ) as ESLint.ConfigData['rules'];
}

/**
 * Converts an ESLint JSON config to a flat config.
 *
 * `convertedEslintrcFiles` holds the workspace-relative eslintrc files the same
 * run converts. A local extends becomes an import only when it resolves to one of them.
 */
export function convertEslintJsonToFlatConfig(
  tree: Tree,
  root: string,
  config: ESLint.ConfigData,
  ignorePaths: string[],
  format: 'cjs' | 'mjs',
  convertedEslintrcFiles: ReadonlySet<string>
): {
  content: string;
  addESLintRC: boolean;
  addESLintJS: boolean;
  addGlobals: boolean;
} {
  ts ??= ensureTypescript();
  const importsMap = new Map<string, string>();
  const exportElements: Expression[] = [];
  let isFlatCompatNeeded = false;
  let isESLintJSNeeded = false;
  let combinedConfig: PropertyAssignment[] = [];
  let languageOptions: PropertyAssignment[] = [];

  if (config.rules) {
    config.rules = preprocessRules(
      config.rules as Record<string, unknown>,
      format
    );
  }
  if (config.overrides) {
    config.overrides = config.overrides.map((override) =>
      override.rules
        ? {
            ...override,
            rules: preprocessRules(
              override.rules as Record<string, unknown>,
              format
            ),
          }
        : override
    );
  }

  if (config.extends) {
    const extendsResult = addExtends(
      tree,
      root,
      importsMap,
      exportElements,
      config.extends,
      format,
      convertedEslintrcFiles
    );
    isFlatCompatNeeded = extendsResult.isFlatCompatNeeded;
    isESLintJSNeeded = extendsResult.isESLintJSNeeded;
  }

  if (config.plugins) {
    addPlugins(importsMap, exportElements, config.plugins, config.processor);
  }

  if (config.parser) {
    const imp = config.parser;
    const parserName = names(imp).propertyName;
    importsMap.set(imp, parserName);

    languageOptions.push(
      ts.factory.createPropertyAssignment(
        'parser',
        ts.factory.createIdentifier(parserName)
      )
    );
  }

  if (config.parserOptions) {
    languageOptions.push(
      ts.factory.createPropertyAssignment(
        'parserOptions',
        generateAst(config.parserOptions)
      )
    );
  }

  // Like FlatCompat, add only enabled environments. Setting a disabled one's globals
  // to "off" would also turn off the ones that other enabled environments define.
  const envConfig = config.env ?? {};
  const envs = Object.keys(envConfig);
  const enabledEnvs = envs.filter((env) => envConfig[env]);
  for (const env of envs.filter((env) => !envConfig[env])) {
    logger.warn(
      `The ESLint config in "${root || '.'}" disables the "${env}" environment. ` +
        `The flat config does not add its globals, but keeps the ones that extended configs define. ` +
        `Set those globals to "off" in "languageOptions.globals" if the project must not use them.`
    );
  }

  if (config.globals || enabledEnvs.length) {
    const builtInEnvs = enabledEnvs.filter((env) => !isPluginEnvironment(env));
    if (builtInEnvs.length) {
      importsMap.set('globals', 'globals');
    }

    languageOptions.push(
      ts.factory.createPropertyAssignment(
        'globals',
        ts.factory.createObjectLiteralExpression([
          ...builtInEnvs.map((env) =>
            ts.factory.createSpreadAssignment(
              accessProperty(ts.factory.createIdentifier('globals'), env)
            )
          ),
          ...getPluginEnvironmentGlobals(config.env, importsMap).map((env) =>
            ts.factory.createSpreadAssignment(env)
          ),
          ...Object.entries(config.globals || {}).map(([key, value]) =>
            ts.factory.createPropertyAssignment(key, generateAst(value))
          ),
        ])
      )
    );
  }

  if (config.settings) {
    combinedConfig.push(
      ts.factory.createPropertyAssignment(
        'settings',
        generateAst(config.settings)
      )
    );
  }

  if (
    config.noInlineConfig !== undefined ||
    config.reportUnusedDisableDirectives !== undefined
  ) {
    combinedConfig.push(
      ts.factory.createPropertyAssignment(
        'linterOptions',
        generateAst({
          noInlineConfig: config.noInlineConfig,
          reportUnusedDisableDirectives: config.reportUnusedDisableDirectives,
        })
      )
    );
  }

  if (languageOptions.length > 0) {
    combinedConfig.push(
      ts.factory.createPropertyAssignment(
        'languageOptions',
        ts.factory.createObjectLiteralExpression(
          languageOptions,
          languageOptions.length > 1
        )
      )
    );
  }

  if (combinedConfig.length > 0) {
    exportElements.push(
      ts.factory.createObjectLiteralExpression(
        combinedConfig,
        combinedConfig.length > 1
      )
    );
  }

  if (config.rules) {
    exportElements.push(generateAst({ rules: config.rules }));
  }

  if (config.overrides) {
    config.overrides.forEach((override) => {
      if (override.extends) {
        const extendsArr = Array.isArray(override.extends)
          ? override.extends
          : [override.extends];
        const mapped = extendsArr.map((e) => ({
          original: e,
          flatConfig: mapNxPluginToFlatConfig(e),
        }));
        const nxFlatConfigs = mapped.flatMap((m) =>
          m.flatConfig ? [m.flatConfig] : []
        );
        const nonNxExtends = mapped
          .filter((m) => !m.flatConfig)
          .map((m) => m.original);

        if (nxFlatConfigs.length > 0) {
          const nxVar = (importsMap.get('@nx/eslint-plugin') as string) ?? 'nx';
          importsMap.set('@nx/eslint-plugin', nxVar);
          nxFlatConfigs.forEach((flatConfig) => {
            exportElements.push(
              generateFlatPredefinedConfig(flatConfig, nxVar, true)
            );
          });

          // Build remaining override without Nx extends
          const remainingOverride = { ...override };
          if (nonNxExtends.length > 0) {
            remainingOverride.extends = nonNxExtends;
          } else {
            delete remainingOverride.extends;
          }

          // Emit remaining override if it has content beyond files and empty rules
          const {
            files: _files,
            rules: remainingRules,
            ...remainingRest
          } = remainingOverride;
          const hasNonEmptyRules =
            remainingRules && Object.keys(remainingRules).length > 0;
          if (Object.keys(remainingRest).length > 0 || hasNonEmptyRules) {
            if (
              remainingOverride.env ||
              remainingOverride.extends ||
              remainingOverride.plugins
            ) {
              isFlatCompatNeeded = true;
            }
            exportElements.push(
              generateFlatOverride(
                remainingOverride,
                format,
                importsMap,
                getPluginEnvironmentGlobals(remainingOverride.env, importsMap)
              )
            );
          }
          return;
        }
      }

      if (override.env || override.extends || override.plugins) {
        isFlatCompatNeeded = true;
      }
      exportElements.push(
        generateFlatOverride(
          override,
          format,
          importsMap,
          getPluginEnvironmentGlobals(override.env, importsMap)
        )
      );
    });
  }

  if (config.ignorePatterns) {
    const patterns = (
      Array.isArray(config.ignorePatterns)
        ? config.ignorePatterns
        : [config.ignorePatterns]
    ).filter(
      (pattern) =>
        // Drop patterns that are meaningless in flat config. `'**/*'` and
        // `'!**/*'` were eslintrc cascading toggles; `node_modules` is already
        // ignored by default. Real negations like `['dist/**', '!dist/keep.js']`
        // are preserved — flat config still supports un-ignoring within a
        // broader ignores block.
        !['**/*', '!**/*', 'node_modules'].includes(pattern)
    );
    if (patterns.length > 0) {
      exportElements.push(
        generateAst({
          ignores: patterns.map((path) => mapFilePath(path)),
        })
      );
    }
  }

  for (const ignorePath of ignorePaths) {
    const ignoreContent = tree.read(ignorePath, 'utf-8');
    if (ignoreContent !== null) {
      const patterns = ignoreContent
        .split(/\r\n|\r|\n/)
        .filter((line) => line.length > 0 && line !== 'node_modules')
        .map((path) => mapFilePath(path));
      if (patterns.length > 0) {
        exportElements.push(generateAst({ ignores: patterns }));
      }
    }
  }

  // create the node list and print it to new file
  const nodeList = createNodeList(importsMap, exportElements, format);
  let content = stringifyNodeList(nodeList);
  if (isFlatCompatNeeded) {
    content = addFlatCompatToFlatConfig(content);
  }

  return {
    content,
    addESLintRC: isFlatCompatNeeded,
    addESLintJS: isESLintJSNeeded,
    addGlobals: importsMap.has('globals'),
  };
}

// Returns the extends path with the suffix Node resolves it to (`.eslintrc` -> `.eslintrc.json`)
// when the run converts that file. Converted root configs are already deleted from the tree.
function resolveConvertedExtends(
  tree: Tree,
  root: string,
  extendsPath: string,
  convertedEslintrcFiles: ReadonlySet<string>
): string | undefined {
  for (const suffix of ['', '.js', '.json']) {
    const candidate = joinPathFragments(root, extendsPath + suffix);
    if (convertedEslintrcFiles.has(candidate)) {
      return extendsPath + suffix;
    }
    if (tree.isFile(candidate)) {
      return undefined;
    }
  }
  return undefined;
}

// add parsed extends to export blocks and add import statements
function addExtends(
  tree: Tree,
  root: string,
  importsMap: Map<string, string | string[]>,
  configBlocks: Expression[],
  extendsValue: string | string[],
  format: 'mjs' | 'cjs',
  convertedEslintrcFiles: ReadonlySet<string>
): { isFlatCompatNeeded: boolean; isESLintJSNeeded: boolean } {
  let isFlatCompatNeeded = false;
  let isESLintJSNeeded = false;
  const extendsConfig = Array.isArray(extendsValue)
    ? extendsValue
    : [extendsValue];

  const eslintrcConfigs: string[] = [];

  // add base extends
  extendsConfig
    .filter((imp) => imp.match(/^\.?(\.\/)/))
    .forEach((imp, index) => {
      // Any other local file stays in place, so it keeps loading through FlatCompat.
      const convertedFile = resolveConvertedExtends(
        tree,
        root,
        imp,
        convertedEslintrcFiles
      );
      if (convertedFile) {
        const localName = index ? `baseConfig${index}` : 'baseConfig';
        configBlocks.push(generateSpreadElement(localName));
        importsMap.set(
          renameLegacyEslintrcFile(convertedFile, format),
          localName
        );
      } else {
        eslintrcConfigs.push(imp);
      }
    });
  // add plugin extends
  const pluginExtends = extendsConfig.filter((imp) => !imp.match(/^\.?(\.\/)/));
  if (pluginExtends.length) {
    const eslintPluginExtends = pluginExtends.filter((imp) =>
      imp.startsWith('eslint:')
    );
    pluginExtends.forEach((imp) => {
      if (imp.startsWith('eslint:')) {
        return;
      }
      const nxFlatConfig = mapNxPluginToFlatConfig(imp);
      if (nxFlatConfig) {
        const nxVar = (importsMap.get('@nx/eslint-plugin') as string) ?? 'nx';
        importsMap.set('@nx/eslint-plugin', nxVar);
        configBlocks.push(
          generateFlatPredefinedConfig(nxFlatConfig, nxVar, true)
        );
      } else {
        eslintrcConfigs.push(imp);
      }
    });

    if (eslintPluginExtends.length) {
      isESLintJSNeeded = true;

      importsMap.set('@eslint/js', 'js');
      eslintPluginExtends.forEach((plugin) => {
        configBlocks.push(
          ts.factory.createPropertyAccessExpression(
            ts.factory.createPropertyAccessExpression(
              ts.factory.createIdentifier('js'),
              ts.factory.createIdentifier('configs')
            ),
            ts.factory.createIdentifier(plugin.slice(7)) // strip 'eslint:' prefix
          )
        );
      });
    }
  }
  if (eslintrcConfigs.length) {
    isFlatCompatNeeded = true;
    isESLintJSNeeded = true;

    configBlocks.push(generatePluginExtendsElement(eslintrcConfigs));
  }

  return { isFlatCompatNeeded, isESLintJSNeeded };
}

function addPlugins(
  importsMap: Map<string, string | string[]>,
  configBlocks: Expression[],
  plugins: string[],
  processor: string | undefined
) {
  // Replace @nx plugin with flat/base predefined config to match fresh generation.
  // flat/base registers the @nx plugin and ignores .nx directory.
  // This runs before overrides are processed, so we set the import name here
  // for Nx extends that may appear in overrides later.
  if (plugins.includes('@nx')) {
    importsMap.set('@nx/eslint-plugin', 'nx');
    configBlocks.push(generateFlatPredefinedConfig('flat/base', 'nx', true));
  }

  const remainingPlugins = plugins.filter((name) => name !== '@nx');
  if (remainingPlugins.length === 0) {
    return;
  }

  const mappedPlugins: { name: string; varName: string; imp: string }[] = [];
  remainingPlugins.forEach((name) => {
    const imp = getPluginImport(name);
    const varName = (importsMap.get(imp) as string) ?? names(imp).propertyName;
    mappedPlugins.push({ name, varName, imp });
  });
  mappedPlugins.forEach(({ varName, imp }) => {
    importsMap.set(imp, varName);
  });
  const pluginsAst = ts.factory.createObjectLiteralExpression(
    [
      ts.factory.createPropertyAssignment(
        'plugins',
        ts.factory.createObjectLiteralExpression(
          mappedPlugins.map(({ name, varName }) => {
            return ts.factory.createPropertyAssignment(
              ts.factory.createStringLiteral(name),
              ts.factory.createIdentifier(varName)
            );
          }),
          mappedPlugins.length > 1
        )
      ),
      ...(processor
        ? [
            ts.factory.createPropertyAssignment(
              'processor',
              ts.factory.createStringLiteral(processor)
            ),
          ]
        : []),
    ],
    false
  );
  configBlocks.push(pluginsAst);
}

// Built-in environments have no slash. eslintrc names a plugin's as `<plugin>/<name>`.
function isPluginEnvironment(env: string): boolean {
  return env.includes('/');
}

// Flat config has no environments. eslintrc reads `<plugin>/<name>` from the
// plugin's `environments[name]`, so spread that environment's globals from the plugin.
// A plugin release without that export, such as eslint-plugin-cypress 5, then adds
// no globals instead of failing the config at load.
function getPluginEnvironmentGlobals(
  env: ESLint.ConfigData['env'],
  importsMap: Map<string, string | string[]>
): Expression[] {
  const envConfig = env ?? {};
  return Object.keys(envConfig)
    .filter((name) => envConfig[name] && isPluginEnvironment(name))
    .map((name) => {
      const separator = name.lastIndexOf('/');
      const imp = getPluginImport(name.slice(0, separator));
      const varName =
        (importsMap.get(imp) as string) ?? names(imp).propertyName;
      importsMap.set(imp, varName);
      return ts.factory.createPropertyAccessChain(
        accessProperty(
          ts.factory.createPropertyAccessExpression(
            ts.factory.createIdentifier(varName),
            'environments'
          ),
          name.slice(separator + 1),
          ts.factory.createToken(ts.SyntaxKind.QuestionDotToken)
        ),
        ts.factory.createToken(ts.SyntaxKind.QuestionDotToken),
        'globals'
      );
    });
}

// `globals.shared-node-browser` would read as a subtraction.
function accessProperty(
  object: Expression,
  name: string,
  questionDotToken?: QuestionDotToken
): Expression {
  const isIdentifier = /^[A-Za-z_$][\w$]*$/.test(name);
  if (questionDotToken) {
    return isIdentifier
      ? ts.factory.createPropertyAccessChain(object, questionDotToken, name)
      : ts.factory.createElementAccessChain(
          object,
          questionDotToken,
          ts.factory.createStringLiteral(name)
        );
  }
  return isIdentifier
    ? ts.factory.createPropertyAccessExpression(object, name)
    : ts.factory.createElementAccessExpression(
        object,
        ts.factory.createStringLiteral(name)
      );
}

const nxPluginToFlatConfigMap: Record<string, string> = {
  'plugin:@nx/typescript': 'flat/typescript',
  'plugin:@nx/javascript': 'flat/javascript',
  'plugin:@nx/react': 'flat/react',
  'plugin:@nx/react-base': 'flat/react-base',
  'plugin:@nx/react-typescript': 'flat/react-typescript',
  'plugin:@nx/react-jsx': 'flat/react-jsx',
  'plugin:@nx/angular': 'flat/angular',
  'plugin:@nx/angular-template': 'flat/angular-template',
  'plugin:@nrwl/nx/typescript': 'flat/typescript',
  'plugin:@nrwl/nx/javascript': 'flat/javascript',
};

function mapNxPluginToFlatConfig(pluginExtend: string): string | undefined {
  return nxPluginToFlatConfigMap[pluginExtend];
}
