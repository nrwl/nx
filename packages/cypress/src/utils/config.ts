import { glob, type Tree } from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { ensureTypescript } from '@nx/js/internal';
import type {
  BinaryExpression,
  ExportAssignment,
  Expression,
  ExpressionStatement,
  MethodSignature,
  ObjectLiteralExpression,
  PropertyAssignment,
  PropertySignature,
  SourceFile,
} from 'typescript';
import type {
  NxComponentTestingOptions,
  NxCypressE2EPresetOptions,
} from '../../plugins/cypress-preset';

export const CYPRESS_CONFIG_FILE_NAME_PATTERN =
  'cypress.config.{js,ts,mjs,cjs}';

const TS_QUERY_COMMON_JS_EXPORT_SELECTOR =
  'BinaryExpression:has(Identifier[name="module"]):has(Identifier[name="exports"])';
const TS_QUERY_EXPORT_CONFIG_PREFIX = `:matches(ExportAssignment, ${TS_QUERY_COMMON_JS_EXPORT_SELECTOR}) `;

// Shared so the CT generator (addDefaultCTConfig) and the
// disable-webpack-ct-just-in-time-compile migration emit the identical note.
export const JIT_COMPILE_DISABLE_COMMENT = [
  '// Cypress 14+ defaults justInTimeCompile to true (webpack only), which can',
  '// intermittently run 0 tests in CI. Remove this line to opt back in.',
];

function toJsStringLiteral(value: string): string {
  return `'${JSON.stringify(value).slice(1, -1).replace(/'/g, "\\'")}'`;
}

function ciSwitch(ciValue: string, value: string): string {
  return `process.env['CI'] ? ${toJsStringLiteral(ciValue)} : ${toJsStringLiteral(value)}`;
}

function stringifyAt(value: unknown, indent: string): string | undefined {
  return JSON.stringify(value, null, 2)?.split('\n').join(`\n${indent}`);
}

type RenderedMember = [key: string, rendered: string | undefined];

function renderObject(members: RenderedMember[], indent: string): string {
  const lines = members
    .filter(([, rendered]) => rendered !== undefined)
    .map(([key, rendered]) => `${indent}  ${JSON.stringify(key)}: ${rendered}`);
  return `{\n${lines.join(',\n')}\n${indent}}`;
}

export function renderE2EPresetOptions(
  options: NxCypressE2EPresetOptions,
  baseUrl: string | undefined
): { presetOptions: string; baseUrl: string | undefined } {
  const { webServerCommands, ciWebServerCommand } = options;
  const webServerCommand = webServerCommands?.default;
  const switchesCommand =
    !!webServerCommands &&
    !!webServerCommand &&
    !!ciWebServerCommand &&
    ciWebServerCommand !== webServerCommand;

  return {
    presetOptions: switchesCommand
      ? renderObject(
          Object.entries(options).map(([key, value]): RenderedMember => [
            key,
            key === 'webServerCommands'
              ? renderObject(
                  Object.entries(webServerCommands).map(
                    ([name, command]): RenderedMember => [
                      name,
                      name === 'default'
                        ? ciSwitch(ciWebServerCommand, webServerCommand)
                        : stringifyAt(command, '    '),
                    ]
                  ),
                  '  '
                )
              : stringifyAt(value, '  '),
          ]),
          ''
        )
      : JSON.stringify(options, null, 2),
    baseUrl: !baseUrl
      ? undefined
      : options.ciBaseUrl && options.ciBaseUrl !== baseUrl
        ? ciSwitch(options.ciBaseUrl, baseUrl)
        : toJsStringLiteral(baseUrl),
  };
}

function addConfigProperty(
  config: ObjectLiteralExpression,
  name: string,
  value: string
): string {
  if (/^\{\s*\}$/.test(config.getText())) {
    return `{\n  ${name}: ${value}\n}`;
  }
  const { printNodeUpdate } = <typeof import('@nx/devkit/internals/js')>(
    require('@nx/devkit/internals/js')
  );
  const { factory } = ensureTypescript();
  // The printer takes nodes, and the value is text.
  let placeholder = '__nxConfigValue__';
  while (config.getText().includes(placeholder)) {
    placeholder += '_';
  }
  return printNodeUpdate(
    config,
    factory.updateObjectLiteralExpression(config, [
      ...config.properties,
      factory.createPropertyAssignment(
        name,
        factory.createIdentifier(placeholder)
      ),
    ]),
    'the Cypress config'
  ).replace(placeholder, () => value);
}

export async function addDefaultE2EConfig(
  cyConfigContents: string,
  options: NxCypressE2EPresetOptions,
  baseUrl: string | undefined
) {
  if (!cyConfigContents) {
    throw new Error('The passed in cypress config file is empty!');
  }
  const { tsquery } = await import('@nx/devkit/internals/utils');
  const ts = ensureTypescript();

  const isCommonJS =
    tsquery.query(cyConfigContents, TS_QUERY_COMMON_JS_EXPORT_SELECTOR).length >
    0;
  const testingTypeConfig = tsquery.query<PropertyAssignment>(
    cyConfigContents,
    `${TS_QUERY_EXPORT_CONFIG_PREFIX} PropertyAssignment:has(Identifier[name="e2e"])`
  );

  let updatedConfigContents = cyConfigContents;

  if (testingTypeConfig.length === 0) {
    // ESM-shape configs use `import.meta.url` (a `file://...` URL string)
    // because it's the most universally available `import.meta` field:
    // Node's native TS strip exposes it in ESM scope, and Cypress's bundled
    // tsx CJS loader provides it too (unlike `import.meta.dirname`, which
    // older tsx versions don't shim). CJS-shape configs use `__filename`
    // since `import.meta` isn't defined in plain CJS scope. The base
    // template is selected to match the workspace's `type` field, so the
    // shape detected here is consistent with how the file will actually be
    // evaluated at runtime. `nxBaseCypressPreset` normalizes either form.
    const pathToConfig = isCommonJS ? '__filename' : 'import.meta.url';
    const rendered = renderE2EPresetOptions(options, baseUrl);
    const configValue = `nxE2EPreset(${pathToConfig}, ${rendered.presetOptions
      .split('\n')
      .join('\n    ')})`;

    const baseUrlContents = rendered.baseUrl
      ? `,\n    baseUrl: ${rendered.baseUrl}`
      : '';

    updatedConfigContents = tsquery.replace(
      cyConfigContents,
      `${TS_QUERY_EXPORT_CONFIG_PREFIX} ObjectLiteralExpression:first-child`,
      (node) =>
        ts.isObjectLiteralExpression(node)
          ? addConfigProperty(
              node,
              'e2e',
              `{
    ...${configValue}${baseUrlContents}
  }`
            )
          : null
    );

    // @nx/cypress's package exports cover both bare and `.js`-suffixed
    // subpath forms, so emit the bare path - matches addDefaultCTConfig and
    // keeps generated configs free of incidental `.js` noise.
    return isCommonJS
      ? `const { nxE2EPreset } = require('@nx/cypress/plugins/cypress-preset');
${updatedConfigContents}`
      : `import { nxE2EPreset } from '@nx/cypress/plugins/cypress-preset';
${updatedConfigContents}`;
  }
  return updatedConfigContents;
}

/**
 * Adds the nxComponentTestingPreset to the cypress config file.
 *
 * Pass `presetImportPath` (e.g. `@nx/angular/plugins/component-testing`) to
 * have the matching `import` (ESM) or `const { ... } = require(...)` (CJS)
 * statement prepended automatically based on the detected module shape.
 * Without it, the caller is responsible for prepending the import - but
 * doing so unconditionally produces mixed-syntax files in CJS workspaces
 * (an ESM `import` followed by a CJS `module.exports`), so prefer passing
 * `presetImportPath`.
 *
 * Pass `cypressMajorVersion` to opt webpack setups out of `justInTimeCompile`
 * on Cypress 14+, where it defaults to `true` and can intermittently run 0
 * tests in CI. The opt-out is emitted as an explicit `justInTimeCompile: false`
 * so it is visible and reversible.
 **/
export async function addDefaultCTConfig(
  cyConfigContents: string,
  options: NxComponentTestingOptions = {},
  presetImportPath?: string,
  cypressMajorVersion?: number | null
) {
  if (!cyConfigContents) {
    throw new Error('The passed in cypress config file is empty!');
  }
  const { tsquery } = await import('@nx/devkit/internals/utils');
  const ts = ensureTypescript();

  const isCommonJS =
    tsquery.query(cyConfigContents, TS_QUERY_COMMON_JS_EXPORT_SELECTOR).length >
    0;
  const testingTypeConfig = tsquery.query<PropertyAssignment>(
    cyConfigContents,
    `${TS_QUERY_EXPORT_CONFIG_PREFIX} PropertyAssignment:has(Identifier[name="component"])`
  );

  let updatedConfigContents = cyConfigContents;

  if (testingTypeConfig.length === 0) {
    // See addDefaultE2EConfig for the rationale on __filename vs
    // import.meta.url.
    const pathToConfig = isCommonJS ? '__filename' : 'import.meta.url';
    // justInTimeCompile only applies to the webpack dev server and only exists
    // on Cypress 14+, where it defaults to true.
    const disableJustInTimeCompile =
      options.bundler !== 'vite' &&
      cypressMajorVersion != null &&
      cypressMajorVersion >= 14;
    let configValue = `nxComponentTestingPreset(${pathToConfig})`;
    if (options) {
      if (options.bundler !== 'vite') {
        // vite is the default bundler, so we don't need to set it
        delete options.bundler;
      }

      if (Object.keys(options).length) {
        // Strings escape their newlines, so this only joins JSON.stringify's own lines.
        const inlineOptions = JSON.stringify(options, null, 1).replace(
          /\n */g,
          ' '
        );
        configValue = `nxComponentTestingPreset(${pathToConfig}, ${inlineOptions})`;
      }
    }

    const jitComment = JIT_COMPILE_DISABLE_COMMENT.map(
      (line) => `    ${line}`
    ).join('\n');
    const componentValue = disableJustInTimeCompile
      ? `{
    ...${configValue},
${jitComment}
    justInTimeCompile: false,
  }`
      : configValue;

    updatedConfigContents = tsquery.replace(
      cyConfigContents,
      `${TS_QUERY_EXPORT_CONFIG_PREFIX} ObjectLiteralExpression:first-child`,
      (node) =>
        ts.isObjectLiteralExpression(node)
          ? addConfigProperty(node, 'component', componentValue)
          : null
    );
  }

  // Re-running the generator must not prepend a second declaration - Cypress
  // loads TS configs through esbuild, which rejects duplicate bindings.
  const isPresetAlreadyDeclared =
    tsquery.query(
      updatedConfigContents,
      ':matches(ImportSpecifier, BindingElement) Identifier[name="nxComponentTestingPreset"]'
    ).length > 0;

  if (presetImportPath && !isPresetAlreadyDeclared) {
    // Use the path verbatim - callers pass the public exported subpath. Don't
    // append `.js`: @nx/react and @nx/angular's package exports only declare
    // the bare `./plugins/component-testing` subpath, so a `.js` suffix
    // breaks strict ESM resolution with ERR_PACKAGE_PATH_NOT_EXPORTED.
    // (addDefaultE2EConfig hard-codes `.js` because @nx/cypress has no
    // exports map - it can get away with the suffix; subpath-exporting
    // packages cannot.)
    const prefix = isCommonJS
      ? `const { nxComponentTestingPreset } = require('${presetImportPath}');\n`
      : `import { nxComponentTestingPreset } from '${presetImportPath}';\n`;
    return `${prefix}${updatedConfigContents}`;
  }

  return updatedConfigContents;
}

/**
 * Adds the mount command for Cypress
 * Make sure after calling this the correct import statement is added
 * to bring in the correct mount from cypress.
 **/
export async function addMountDefinition(cmpCommandFileContents: string) {
  if (!cmpCommandFileContents) {
    throw new Error('The passed in cypress component file is empty!');
  }
  const { tsquery } = await import('@nx/devkit/internals/utils');
  const ts = ensureTypescript();
  const hasMountCommand =
    tsquery.query<MethodSignature | PropertySignature>(
      cmpCommandFileContents,
      'CallExpression StringLiteral[value="mount"]'
    )?.length > 0;

  if (hasMountCommand) {
    return cmpCommandFileContents;
  }

  const mountCommand = `Cypress.Commands.add('mount', mount);`;

  const updatedInterface = tsquery.replace(
    cmpCommandFileContents,
    'InterfaceDeclaration',
    (node) => {
      if (!ts.isInterfaceDeclaration(node)) {
        return null;
      }
      const members = [
        ...node.members.map((m) => m.getText()),
        'mount: typeof mount;',
      ];
      return `interface ${node.name.getText()}${
        node.typeParameters
          ? `<${node.typeParameters.map((p) => p.getText()).join(', ')}>`
          : ''
      } {
      ${members.join('\n      ')}
    }`;
    }
  );
  return `${updatedInterface}\n${mountCommand}`;
}

export function getProjectCypressConfigPath(
  tree: Tree,
  projectRoot: string
): string {
  const cypressConfigPaths = glob(tree, [
    joinPathFragments(projectRoot, CYPRESS_CONFIG_FILE_NAME_PATTERN),
  ]);
  if (cypressConfigPaths.length === 0) {
    throw new Error(`Could not find a cypress config file in ${projectRoot}.`);
  }

  return cypressConfigPaths[0];
}

export function resolveCypressConfigObject(
  cypressConfigContents: string
): ObjectLiteralExpression | null {
  const ts = ensureTypescript();

  const { tsquery } = <typeof import('@nx/devkit/internals/utils')>(
    require('@nx/devkit/internals/utils')
  );
  const sourceFile = tsquery.ast(cypressConfigContents);

  const exportDefaultStatement = sourceFile.statements.find(
    (statement): statement is ExportAssignment =>
      ts.isExportAssignment(statement)
  );

  if (exportDefaultStatement) {
    return resolveObjectLiteral(exportDefaultStatement.expression, sourceFile);
  }

  const moduleExportsStatement = sourceFile.statements.find(
    (
      statement
    ): statement is ExpressionStatement & { expression: BinaryExpression } =>
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.left.getText() === 'module.exports'
  );

  if (moduleExportsStatement) {
    return resolveObjectLiteral(
      moduleExportsStatement.expression.right,
      sourceFile
    );
  }

  return null;
}

/**
 * Resolves the object literal an expression stands for in a Cypress config
 * file: the literal itself, the argument of a `defineConfig()` call, or a
 * variable declared at the top level of the file that holds either. Anything
 * else (a spread, a function call, an import) resolves to `null`.
 */
export function resolveObjectLiteral(
  expression: Expression,
  sourceFile: SourceFile,
  visitedIdentifiers = new Set<string>()
): ObjectLiteralExpression | null {
  const ts = ensureTypescript();

  if (ts.isObjectLiteralExpression(expression)) {
    return expression;
  }

  if (
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === 'defineConfig' &&
    expression.arguments[0]
  ) {
    return resolveObjectLiteral(
      expression.arguments[0],
      sourceFile,
      visitedIdentifiers
    );
  }

  if (ts.isIdentifier(expression)) {
    // `const a = b; const b = a;` would otherwise loop forever.
    if (visitedIdentifiers.has(expression.text)) {
      return null;
    }
    visitedIdentifiers.add(expression.text);

    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) {
        continue;
      }
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === expression.text
        ) {
          return declaration.initializer
            ? resolveObjectLiteral(
                declaration.initializer,
                sourceFile,
                visitedIdentifiers
              )
            : null;
        }
      }
    }
  }

  return null;
}
