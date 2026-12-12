import {
  applyChangesToString,
  ChangeType,
  ensurePackage,
  getDependencyVersionFromPackageJson,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import {
  getResolvedPackageVersion,
  getSatisfyingInstalledPackageVersion,
  tsquery,
} from '@nx/devkit/internals/utils';
import {
  hasParseErrors,
  type SourceFileChecker,
  type SourceFileSymbol,
  withSourceFileChecker,
} from '@nx/devkit/internals/js';
import { ensureTypescript } from '@nx/js/internal';
import type {
  Expression,
  ExportAssignment,
  FunctionDeclaration,
  Identifier,
  Node,
  ObjectLiteralExpression,
  PropertyAssignment,
  SourceFile,
  StringLiteral,
} from 'typescript';
import { coerce, lt, major, minVersion, validRange } from 'semver';
import { getConfigFilePath } from '../generators/convert-to-inferred/lib/utils';
import {
  getInstalledStorybookVersion,
  nxVersion,
  playwrightVersion,
} from './versions';

export const vitestAddonName = '@storybook/addon-vitest';

// The first addon version that applies `.storybook/preview` to the tests
// without a setup file calling `setProjectAnnotations`. It peers the same
// Storybook version.
export const minimumAddonVersion = '10.3.0';

// The first addon version that peers Vitest 5. The addon follows the Storybook
// version it is installed at.
const minimumAddonVersionForVitest5 = '10.6.1';

// The addon only runs on the Vite builder. It checks the resolved builder, so
// this list is conservative rather than exhaustive. `@storybook/sveltekit` uses
// the Vite builder despite the name.
const viteBuilderFrameworks = new Set([
  '@storybook/angular-vite',
  '@storybook/react-vite',
  '@storybook/react-native-web-vite',
  '@storybook/tanstack-react',
  '@storybook/vue-vite',
  '@storybook/vue3-vite',
  '@storybook/svelte-vite',
  '@storybook/sveltekit',
  '@storybook/web-components-vite',
  '@storybook/html-vite',
  '@storybook/preact-vite',
  '@storybook/nextjs-vite',
]);

export function isViteBuilderFramework(framework: string | undefined) {
  return framework !== undefined && viteBuilderFrameworks.has(framework);
}

// Named so that neither `@nx/vitest` nor a root `test.projects` glob over
// `vitest.config.*` picks it up as a unit-test config.
const storybookVitestConfigBaseName = 'vitest.storybook.config';
const storybookVitestConfigExtensions = ['mts', 'mjs', 'ts', 'js'];

export function findStorybookVitestConfig(
  exists: (path: string) => boolean,
  projectRoot: string
): string | undefined {
  return storybookVitestConfigExtensions
    .map((extension) => `${storybookVitestConfigBaseName}.${extension}`)
    .find((fileName) => exists(joinPathFragments(projectRoot, fileName)));
}

export type VitestAddonSetup =
  | { kind: 'ready'; devDependencies: Record<string, string> }
  | { kind: 'unsupported'; reason: string };

/**
 * Registers `@storybook/addon-vitest` in the project's Storybook config and
 * writes a Vitest config that runs the project's stories in Chromium. Returns
 * the packages to install. Writes nothing when the project can't use the addon.
 */
export function setUpVitestAddon(
  tree: Tree,
  projectRoot: string
): VitestAddonSetup {
  const configDir = joinPathFragments(projectRoot, '.storybook');
  const mainConfigPath = getConfigFilePath(tree, configDir);
  if (!mainConfigPath) {
    return {
      kind: 'unsupported',
      reason: `No Storybook config was found in "${configDir}".`,
    };
  }

  const storybookVersion = getInstalledStorybookVersion(tree);
  if (!storybookVersion) {
    return {
      kind: 'unsupported',
      reason: 'Storybook is not installed in the workspace.',
    };
  }

  for (const packageName of ['storybook', vitestAddonName]) {
    const version = getResolvedPackageVersion(tree, packageName);
    if (version && lt(version, minimumAddonVersion)) {
      return {
        kind: 'unsupported',
        reason: `${vitestAddonName} applies ".storybook/preview" to the tests from version ${minimumAddonVersion}, and the workspace uses ${packageName} ${version}. Upgrade ${packageName} to ${minimumAddonVersion} or later.`,
      };
    }
  }

  const declaredVitestVersion = getDependencyVersionFromPackageJson(
    tree,
    'vitest'
  );
  const vitestVersion = declaredVitestVersion ?? selectVitestVersion(tree);
  if (resolvedMajor(tree, 'vitest', vitestVersion) < 4) {
    return {
      kind: 'unsupported',
      reason: `${vitestAddonName} needs Vitest 4 or later, and the workspace uses vitest "${vitestVersion}".`,
    };
  }

  if (resolvedMajor(tree, 'vitest', vitestVersion) >= 5) {
    for (const packageName of ['storybook', vitestAddonName]) {
      const version = getResolvedPackageVersion(tree, packageName);
      if (version && lt(version, minimumAddonVersionForVitest5)) {
        return {
          kind: 'unsupported',
          reason: `${vitestAddonName} supports Vitest 5 from version ${minimumAddonVersionForVitest5}, and the workspace uses vitest "${vitestVersion}" with ${packageName} ${version}. Upgrade ${packageName} to ${minimumAddonVersionForVitest5} or later, or use Vitest 4.`,
        };
      }
    }
  }

  // The provider peers the exact Vitest version, which an `npm:` alias, a tag
  // or a URL spec doesn't give.
  const providerVersion = validRange(vitestVersion)
    ? vitestVersion
    : getSatisfyingInstalledPackageVersion(tree, 'vitest', vitestVersion);
  if (!providerVersion) {
    return {
      kind: 'unsupported',
      reason: `@vitest/browser-playwright must match the installed Vitest version, and no installed vitest matches the workspace's "${vitestVersion}". Install your dependencies first.`,
    };
  }

  const mainConfig = tree.read(mainConfigPath, 'utf-8')!;
  const viteConfigPath = readViteConfigPath(mainConfig);
  if (viteConfigPath === undefined) {
    return {
      kind: 'unsupported',
      reason: `The "viteConfigPath" option in "${mainConfigPath}" isn't a string, so Nx can't point the Vitest config at the same Vite config.`,
    };
  }
  const updatedMainConfig = addVitestAddonToMainConfig(
    mainConfigPath,
    mainConfig
  );
  if (updatedMainConfig === undefined) {
    return {
      kind: 'unsupported',
      reason: `Nx can't tell whether "${mainConfigPath}" registers ${vitestAddonName}. Nx reads the "addons" list of the exported config, with the addon as '${vitestAddonName}' or getAbsolutePath('${vitestAddonName}'). Storybook's upgrade wraps addon names with a getAbsolutePath or wrapForPnp function in the file, so that function must be the getAbsolutePath Storybook generates. Set up the project by hand.`,
    };
  }
  tree.write(mainConfigPath, updatedMainConfig);

  if (!findStorybookVitestConfig((path) => tree.exists(path), projectRoot)) {
    // The Vitest config follows the module format of the Storybook config.
    const extension = /\.[cm]?ts$/.test(mainConfigPath) ? 'mts' : 'mjs';
    tree.write(
      joinPathFragments(
        projectRoot,
        `${storybookVitestConfigBaseName}.${extension}`
      ),
      storybookVitestConfig(viteConfigPath.path)
    );
  }

  return {
    kind: 'ready',
    devDependencies: {
      [vitestAddonName]: storybookVersion,
      vitest: vitestVersion,
      '@vitest/browser-playwright': providerVersion,
      playwright: playwrightVersion,
    },
  };
}

function selectVitestVersion(tree: Tree): string {
  ensurePackage('@nx/vitest', nxVersion);
  const {
    vitestVersions,
  }: typeof import('@nx/vitest/internal') = require('@nx/vitest/internal');
  return vitestVersions(tree).vitestVersion;
}

// The major the install will use: the installed version when it satisfies the
// declared range, else the range's lowest version.
function resolvedMajor(
  tree: Tree,
  packageName: string,
  versionRange: string
): number {
  const resolved = getResolvedPackageVersion(tree, packageName);
  return resolved ? major(resolved) : lowestMajor(versionRange);
}

function lowestMajor(versionRange: string): number {
  const lowest = validRange(versionRange)
    ? minVersion(versionRange)
    : coerce(versionRange);
  // A tag such as "latest" has no lower bound to check.
  return lowest ? major(lowest) : Infinity;
}

type ObjectMember = ObjectLiteralExpression['properties'][number];

/**
 * Returns the config with the addon added to the `addons` list of the object
 * it exports, unchanged when that list already registers the addon, or
 * `undefined` when the export, the object or the list is not written in a
 * form that shows what Storybook loads.
 */
export function addVitestAddonToMainConfig(
  mainConfigPath: string,
  mainConfig: string
): string | undefined {
  const ts = ensureTypescript();
  if (
    hasParseErrors(
      ts.createSourceFile(
        mainConfigPath,
        mainConfig,
        ts.ScriptTarget.Latest,
        true
      )
    )
  ) {
    return undefined;
  }
  return withSourceFileChecker(
    mainConfigPath,
    mainConfig,
    (sourceFile, checker) => {
      const configObject = findExportedConfigObject(sourceFile, checker);
      if (!configObject) {
        return undefined;
      }
      // Storybook's upgrade would wrap the addon's name with a helper Nx can't
      // read.
      const pathHelper = readPathHelper(sourceFile, checker, configObject);
      if (pathHelper.kind === 'other') {
        return undefined;
      }

      const addonEntry = `'${vitestAddonName}'`;

      const members = configObject.properties;
      const addonsMembers = members.filter(
        (member) => propertyName(member) === 'addons'
      );
      if (addonsMembers.length === 0) {
        // A spread or computed key could set its own `addons`.
        if (members.some((member) => propertyName(member) === undefined)) {
          return undefined;
        }
        return applyChangesToString(mainConfig, [
          {
            type: ChangeType.Insert,
            index: configObject.getStart() + 1,
            text: `\n  addons: [${addonEntry}],`,
          },
        ]);
      }

      const [addons] = addonsMembers;
      if (
        addonsMembers.length > 1 ||
        !ts.isPropertyAssignment(addons) ||
        !ts.isArrayLiteralExpression(addons.initializer) ||
        // A later spread or computed key could replace the list.
        members
          .slice(members.indexOf(addons) + 1)
          .some((member) => propertyName(member) === undefined)
      ) {
        return undefined;
      }
      const list = addons.initializer;

      const isAddonString = (node: Node | undefined): boolean =>
        node !== undefined &&
        ts.isStringLiteral(node) &&
        node.text === vitestAddonName;
      const isAddonName = (node: Node): boolean =>
        isAddonString(node) ||
        (pathHelper.kind === 'generated' &&
          ts.isCallExpression(node) &&
          node.arguments.length === 1 &&
          checker.getSymbolAtLocation(node.expression) === pathHelper.symbol &&
          isAddonString(node.arguments[0]));
      // An object registers the addon through a single `name` that nothing
      // else in the object can replace.
      const registersAddon = (element: Node): boolean =>
        isAddonName(element) ||
        (ts.isObjectLiteralExpression(element) &&
          element.properties.every(
            (property) => propertyName(property) !== undefined
          ) &&
          element.properties.filter(
            (property) => propertyName(property) === 'name'
          ).length === 1 &&
          element.properties.some(
            (property) =>
              ts.isPropertyAssignment(property) &&
              propertyName(property) === 'name' &&
              isAddonName(property.initializer)
          ));
      if (list.elements.some(registersAddon)) {
        return mainConfig;
      }
      // A spread could register the addon, and so could any other element
      // that mentions it.
      if (
        list.elements.some((element) => ts.isSpreadElement(element)) ||
        list.getText(sourceFile).includes(vitestAddonName)
      ) {
        return undefined;
      }

      const lastElement = list.elements.at(-1);
      return applyChangesToString(mainConfig, [
        lastElement
          ? {
              type: ChangeType.Insert,
              index: lastElement.getEnd(),
              text: `, ${addonEntry}`,
            }
          : {
              type: ChangeType.Insert,
              index: list.getStart() + 1,
              text: addonEntry,
            },
      ]);
    }
  );
}

// By the property's own name: a `:has(Identifier[name=...])` selector also
// matches properties whose value mentions an identifier of that name.
function findPropertiesNamed(
  sourceFile: SourceFile,
  name: string
): Array<ObjectMember & { parent: ObjectLiteralExpression }> {
  return tsquery
    .query<ObjectLiteralExpression>(sourceFile, 'ObjectLiteralExpression')
    .flatMap((object) =>
      object.properties.filter((property) => propertyName(property) === name)
    ) as Array<ObjectMember & { parent: ObjectLiteralExpression }>;
}

// Spreads and computed keys have no name to read.
function propertyName(property: ObjectMember): string | undefined {
  return property.name && 'text' in property.name
    ? property.name.text
    : undefined;
}

/**
 * The object literal the config exports, when the export is written as
 * `export default {...}`, as `export default x` for a top-level `const x`
 * that nothing else in the file refers to, or as
 * `export default defineMain({...})` with Storybook's `defineMain`, which
 * returns its argument.
 */
function findExportedConfigObject(
  sourceFile: SourceFile,
  checker: SourceFileChecker
): ObjectLiteralExpression | undefined {
  const ts = ensureTypescript();
  const unwrap = (node: Node | undefined): Node | undefined => {
    while (
      node &&
      (ts.isAsExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isParenthesizedExpression(node))
    ) {
      node = node.expression;
    }
    return node;
  };

  const defaultExports = sourceFile.statements.filter(
    (statement): statement is ExportAssignment =>
      ts.isExportAssignment(statement) && !statement.isExportEquals
  );
  if (defaultExports.length !== 1) {
    return undefined;
  }
  let config = unwrap(defaultExports[0].expression);
  if (config && ts.isIdentifier(config)) {
    config = unwrap(findSoleConstInitializer(sourceFile, checker, config));
  } else if (config && ts.isCallExpression(config)) {
    config =
      config.arguments.length === 1 &&
      ts.isIdentifier(config.expression) &&
      config.expression.text === 'defineMain' &&
      importsDefineMain(sourceFile)
        ? unwrap(config.arguments[0])
        : undefined;
  }
  return config && ts.isObjectLiteralExpression(config) ? config : undefined;
}

// The initializer of the top-level `const` that `exported` refers to, when its
// declaration and the export are the only references to it.
function findSoleConstInitializer(
  sourceFile: SourceFile,
  checker: SourceFileChecker,
  exported: Identifier
): Node | undefined {
  const ts = ensureTypescript();
  const binding = checker.getSymbolAtLocation(exported);
  const declaration = binding?.valueDeclaration;
  if (
    !declaration ||
    !ts.isVariableDeclaration(declaration) ||
    !ts.isIdentifier(declaration.name) ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    !(declaration.parent.flags & ts.NodeFlags.Const) ||
    declaration.parent.parent.parent !== sourceFile
  ) {
    return undefined;
  }
  return findReferences(sourceFile, checker, binding).length === 2
    ? declaration.initializer
    : undefined;
}

// Every identifier in the file that refers to `binding`, shorthand properties
// included.
function findReferences(
  sourceFile: SourceFile,
  checker: SourceFileChecker,
  binding: SourceFileSymbol
): Identifier[] {
  const ts = ensureTypescript();
  const references: Identifier[] = [];
  const visit = (node: Node) => {
    if (ts.isIdentifier(node) && node.text === binding.name) {
      const symbol =
        ts.isShorthandPropertyAssignment(node.parent) &&
        node.parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : checker.getSymbolAtLocation(node);
      if (symbol === binding) {
        references.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

type PathHelper =
  | { kind: 'absent' }
  | { kind: 'generated'; symbol: SourceFileSymbol }
  | { kind: 'other' };

/**
 * The helper Storybook's upgrade wraps addon names with: a top-level
 * `getAbsolutePath` or `wrapForPnp`, which Storybook picks by name. It is
 * `generated` only when it is the `getAbsolutePath` that Nx's templates and
 * Storybook declare, and the file only calls it.
 */
function readPathHelper(
  sourceFile: SourceFile,
  checker: SourceFileChecker,
  location: Node
): PathHelper {
  const ts = ensureTypescript();
  const helpers = checker
    .getSymbolsInScope(location, ts.SymbolFlags.Value | ts.SymbolFlags.Alias)
    .filter(
      (symbol) =>
        symbol.name === 'getAbsolutePath' || symbol.name === 'wrapForPnp'
    );
  if (helpers.length === 0) {
    return { kind: 'absent' };
  }
  const [helper] = helpers;
  const declaration =
    helper.declarations?.length === 1 ? helper.declarations[0] : undefined;
  return helpers.length === 1 &&
    declaration &&
    ts.isFunctionDeclaration(declaration) &&
    declaration.name?.text === 'getAbsolutePath' &&
    isGeneratedPathHelper(checker, declaration) &&
    findReferences(sourceFile, checker, helper).every(
      (reference) =>
        reference === declaration.name ||
        (ts.isCallExpression(reference.parent) &&
          reference.parent.expression === reference)
    )
    ? { kind: 'generated', symbol: helper }
    : { kind: 'other' };
}

// `function getAbsolutePath(value) { return dirname(fileURLToPath(
// import.meta.resolve(`${value}/package.json`))); }`, with `dirname` and
// `fileURLToPath` imported from Node.js under any local name.
function isGeneratedPathHelper(
  checker: SourceFileChecker,
  helper: FunctionDeclaration
): boolean {
  const ts = ensureTypescript();
  const [parameter] = helper.parameters;
  const [statement] = helper.body?.statements ?? [];
  if (
    helper.parent.kind !== ts.SyntaxKind.SourceFile ||
    helper.modifiers?.length ||
    helper.asteriskToken ||
    helper.typeParameters ||
    helper.parameters.length !== 1 ||
    !ts.isIdentifier(parameter.name) ||
    parameter.dotDotDotToken ||
    parameter.initializer ||
    helper.body?.statements.length !== 1 ||
    !ts.isReturnStatement(statement) ||
    !statement.expression
  ) {
    return false;
  }

  const isNodeImport = (
    callee: Expression,
    name: string,
    modules: string[]
  ): boolean => {
    const declarations = ts.isIdentifier(callee)
      ? checker.getSymbolAtLocation(callee)?.declarations
      : undefined;
    const specifier = declarations?.length === 1 ? declarations[0] : undefined;
    if (!specifier || !ts.isImportSpecifier(specifier)) {
      return false;
    }
    const clause = specifier.parent.parent;
    const moduleSpecifier = clause.parent.moduleSpecifier;
    return (
      (specifier.propertyName ?? specifier.name).text === name &&
      !specifier.isTypeOnly &&
      !clause.isTypeOnly &&
      ts.isStringLiteral(moduleSpecifier) &&
      modules.includes(moduleSpecifier.text)
    );
  };
  const soleArgument = (
    node: Node | undefined,
    isCallee: (callee: Expression) => boolean
  ): Expression | undefined =>
    node &&
    ts.isCallExpression(node) &&
    !node.questionDotToken &&
    !node.typeArguments &&
    node.arguments.length === 1 &&
    isCallee(node.expression)
      ? node.arguments[0]
      : undefined;

  const fileUrl = soleArgument(statement.expression, (callee) =>
    isNodeImport(callee, 'dirname', ['node:path', 'path'])
  );
  const resolved = soleArgument(fileUrl, (callee) =>
    isNodeImport(callee, 'fileURLToPath', ['node:url', 'url'])
  );
  const packageJson = soleArgument(
    resolved,
    (callee) =>
      ts.isPropertyAccessExpression(callee) &&
      !callee.questionDotToken &&
      ts.isMetaProperty(callee.expression) &&
      callee.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      callee.expression.name.text === 'meta' &&
      callee.name.text === 'resolve'
  );
  if (
    !packageJson ||
    !ts.isTemplateExpression(packageJson) ||
    packageJson.head.text !== '' ||
    packageJson.templateSpans.length !== 1
  ) {
    return false;
  }
  const [span] = packageJson.templateSpans;
  return (
    ts.isIdentifier(span.expression) &&
    checker.getSymbolAtLocation(span.expression) ===
      checker.getSymbolAtLocation(parameter.name) &&
    ts.isTemplateTail(span.literal) &&
    span.literal.text === '/package.json'
  );
}

function importsDefineMain(sourceFile: SourceFile): boolean {
  const ts = ensureTypescript();
  return sourceFile.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      /^@storybook\/[^/]+\/node$/.test(statement.moduleSpecifier.text) &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some(
        (element) =>
          element.name.text === 'defineMain' &&
          (element.propertyName ?? element.name).text === 'defineMain'
      )
  );
}

/**
 * The `viteConfigPath` builder option Storybook loads the Vite config from:
 * `{ path: undefined }` when it isn't set, `undefined` when it isn't a string.
 */
function readViteConfigPath(
  mainConfig: string
): { path: string | undefined } | undefined {
  const properties = findPropertiesNamed(
    tsquery.ast(mainConfig),
    'viteConfigPath'
  );
  if (properties.length === 0) {
    return { path: undefined };
  }
  const [property] = properties as Partial<PropertyAssignment>[];
  const value = tsquery
    .query<StringLiteral>(property as Node, 'StringLiteral')
    .find((literal) => literal === property.initializer);
  return properties.length === 1 && value ? { path: value.text } : undefined;
}

// Storybook resolves a relative `viteConfigPath` against its working
// directory, which is the project root in Nx targets.
const storybookVitestConfig = (
  viteConfigPath: string | undefined
) => `import { join${viteConfigPath === undefined ? '' : ', resolve'} } from 'node:path';
import { loadConfigFromFile } from 'vite';
import { defineConfig, mergeConfig } from 'vitest/config';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';

// Runs the project's stories as tests in Chromium.
// See https://storybook.js.org/docs/writing-tests/integrations/vitest-addon
export default defineConfig(async (configEnv) => {
  // Storybook builds the stories with the project's Vite config, so the tests
  // use it too, without its unit test settings.
  const viteConfig = (
    await loadConfigFromFile(configEnv, ${viteConfigPath === undefined ? 'undefined' : `resolve(import.meta.dirname, ${JSON.stringify(viteConfigPath)})`}, import.meta.dirname)
  )?.config;
  return mergeConfig(
    { ...viteConfig, test: undefined },
    {
      root: import.meta.dirname,
      plugins: [
        storybookTest({ configDir: join(import.meta.dirname, '.storybook') }),
      ],
      test: {
        name: 'storybook',
        browser: {
          enabled: true,
          headless: true,
          provider: playwright({}),
          instances: [{ browser: 'chromium' }],
        },
      },
    }
  );
});
`;
