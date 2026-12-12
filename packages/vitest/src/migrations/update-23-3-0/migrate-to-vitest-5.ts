import {
  formatFiles,
  readJson,
  updateJson,
  visitNotIgnoredFiles,
  type Tree,
} from '@nx/devkit/generators';
import {
  tsquery,
  ensureTypescript,
  getInstalledPackageVersion,
} from '@nx/devkit/internals/utils';
import { addVitestTempFilesToGitIgnore } from '../../utils/ignore-vitest-temp-files';
import { major } from 'semver';
import type {
  ExportSpecifier,
  ImportSpecifier,
  PropertyAccessExpression,
  SourceFile,
  StringLiteral,
} from 'typescript';

const TEST_CALLEES = new Set(['test', 'it', 'describe', 'suite', 'bench']);

/**
 * Hybrid migration paired with `ai-instructions-for-vitest-5.md`. Applies the
 * handful of Vitest 4 -> 5 changes that have one correct answer and forwards
 * everything else to the paired prompt.
 *
 * The apply set is deliberately small: the rest of v5's breaking changes are
 * runtime semantics (mock clearing, unawaited assertions, hoisting) that a
 * test run surfaces far better than a codemod can guess at.
 */
export default async function migrateToVitest5(tree: Tree) {
  const unhandled: string[] = [];

  addVitestTempFilesToGitIgnore(tree);
  const addedVite = declareVitePeerDependency(tree);

  visitNotIgnoredFiles(tree, '', (filePath) => {
    if (!isJsOrTsFile(filePath)) return;
    const contents = tree.read(filePath, 'utf-8');
    if (!contents) return;

    const hasEntryPoints = contents.includes('vitest/');
    const hasSequential = contents.includes('sequential');
    if (!hasEntryPoints && !hasSequential) return;

    const sourceFile = tsquery.ast(contents);
    if (hasEntryPoints) {
      rewriteRemovedEntryPoints(
        tree,
        filePath,
        contents,
        sourceFile,
        unhandled
      );
    }
    if (hasSequential) {
      detectSequentialUsage(filePath, sourceFile, unhandled);
    }
  });

  await formatFiles(tree);

  const result: { nextSteps?: string[]; agentContext?: string[] } = {};
  if (addedVite) {
    result.nextSteps = [
      `Added \`vite\` to the root \`package.json\` devDependencies, matching the version already resolved in the workspace. Vitest 4 depended on Vite directly; Vitest 5 only declares it as a required peer, so a workspace that relied on the transitive copy has none after the upgrade.`,
    ];
  }
  if (unhandled.length > 0) result.agentContext = unhandled;
  return result;
}

// Fallback only. The workspace's own resolved vite is preferred, since moving
// a 6.4 or 7.x workspace to 8 is a bundler major riding inside a test upgrade.
const FALLBACK_VITE_VERSION = '^8.0.0';

/**
 * Vitest 4 listed `vite` in `dependencies`, so workspaces that only ran tests
 * never had to declare it. Vitest 5 dropped it to a required peer.
 */
function declareVitePeerDependency(tree: Tree): boolean {
  if (!tree.exists('package.json')) return false;
  const packageJson = readJson(tree, 'package.json');
  const hasVitest =
    packageJson.dependencies?.['vitest'] ??
    packageJson.devDependencies?.['vitest'];
  if (!hasVitest) return false;
  if (
    packageJson.dependencies?.['vite'] ??
    packageJson.devDependencies?.['vite']
  )
    return false;

  const installedVite = getInstalledPackageVersion('vite');
  updateJson(tree, 'package.json', (json) => {
    json.devDependencies ??= {};
    json.devDependencies['vite'] = installedVite
      ? `^${major(installedVite)}.0.0`
      : FALLBACK_VITE_VERSION;
    return json;
  });
  return true;
}

const TS_JS_RE = /\.[cm]?[jt]sx?$/;
function isJsOrTsFile(filePath: string): boolean {
  return TS_JS_RE.test(filePath);
}

/**
 * v5 removed the deprecated deep entry points. A specifier is only rewritten
 * when every one of its v4 exports landed in a single v5 module; the rest are
 * described for the agent, because their exports scattered or disappeared.
 */
const REMOVED_ENTRY_POINTS: Record<
  string,
  { replacement?: string; note: string }
> = {
  'vitest/reporters': {
    replacement: 'vitest/node',
    note: 'its reporter exports are now in `vitest/node`',
  },
  'vitest/coverage': {
    replacement: 'vitest/node',
    note: '`BaseCoverageProvider` is now in `vitest/node`',
  },
  'vitest/snapshot': {
    replacement: 'vitest/runtime',
    note: 'its snapshot exports are now in `vitest/runtime`',
  },
  'vitest/environments': {
    replacement: 'vitest/runtime',
    note: 'its environment exports are now in `vitest/runtime`',
  },
  'vitest/suite': {
    note: 'its exports did not survive as module exports. `getCurrentSuite` and `createTaskCollector` are static members of `TestRunner` (exported from `vitest`), and the rest were removed. Rebind the use sites rather than repointing the import',
  },
  'vitest/runners': {
    note: 'its exports split up. `VitestTestRunner` is exported from `vitest`, `VitestRunner` from `vitest/runtime`, and `NodeBenchmarkRunner` was removed with the old benchmark API',
  },
};

/**
 * Exports the v5 benchmark rewrite removed outright. A file importing one of
 * these from `vitest/reporters` cannot simply be repointed.
 */
const REMOVED_SYMBOLS = new Set([
  'BenchmarkBuiltinReporters',
  'BenchmarkReporter',
  'BenchmarkReportsMap',
  'VerboseBenchmarkReporter',
  'NodeBenchmarkRunner',
]);

/**
 * Only import and export declarations are rewritten. A removed specifier
 * reached any other way still has to go, so name it for the agent.
 */
function reportUnrewritableSpecifiers(
  sourceFile: SourceFile,
  moduleSpecifiers: StringLiteral[],
  filePath: string,
  unhandled: string[]
): void {
  const specifierStarts = new Set(
    moduleSpecifiers.map((node) => node.getStart(sourceFile))
  );
  const stragglers = new Set(
    tsquery
      .query<StringLiteral>(sourceFile, 'StringLiteral')
      .filter(
        (node) =>
          node.text in REMOVED_ENTRY_POINTS &&
          !specifierStarts.has(node.getStart(sourceFile))
      )
      .map((node) => node.text)
  );

  for (const specifier of stragglers) {
    unhandled.push(
      `${filePath} references \`${specifier}\` outside an import or export declaration. Vitest 5 removed it: ${REMOVED_ENTRY_POINTS[specifier].note}.`
    );
  }
}

function rewriteRemovedEntryPoints(
  tree: Tree,
  filePath: string,
  contents: string,
  sourceFile: SourceFile,
  unhandled: string[]
): void {
  const specifiers = tsquery.query<StringLiteral>(
    sourceFile,
    'ImportDeclaration > StringLiteral, ExportDeclaration > StringLiteral'
  );
  reportUnrewritableSpecifiers(sourceFile, specifiers, filePath, unhandled);

  const opaqueStarts = new Set(
    tsquery
      .query<StringLiteral>(sourceFile, OPAQUE_DECLARATIONS)
      .map((node) => node.getStart(sourceFile))
  );

  let updated = contents;
  let changed = false;
  // Right-to-left so earlier offsets stay valid as the text shifts.
  for (const specifier of [...specifiers].reverse()) {
    const entryPoint = REMOVED_ENTRY_POINTS[specifier.text];
    if (!entryPoint) continue;

    const blocker = whyNotRewritable(
      specifier,
      entryPoint,
      opaqueStarts,
      sourceFile
    );
    if (blocker) {
      unhandled.push(
        `${filePath} imports from \`${specifier.text}\`, which Vitest 5 removed: ${blocker}.`
      );
      continue;
    }

    updated =
      updated.slice(0, specifier.getStart(sourceFile) + 1) +
      entryPoint.replacement +
      updated.slice(specifier.getEnd() - 1);
    changed = true;
  }

  if (changed) tree.write(filePath, updated);
}

/**
 * Declarations that take a whole module instead of naming what they use, so
 * there is no symbol list to check against the ones Vitest 5 removed.
 */
const OPAQUE_DECLARATIONS = [
  'ImportDeclaration:has(NamespaceImport) > StringLiteral',
  'ExportDeclaration:has(NamespaceExport) > StringLiteral',
  'ImportDeclaration:has(ImportClause > Identifier) > StringLiteral',
  'ExportDeclaration:not(:has(ExportSpecifier)) > StringLiteral',
].join(', ');

/** The reason this specifier cannot be repointed, if there is one. */
function whyNotRewritable(
  specifier: StringLiteral,
  entryPoint: { replacement?: string; note: string },
  opaqueStarts: Set<number>,
  sourceFile: SourceFile
): string | undefined {
  if (!entryPoint.replacement) {
    return entryPoint.note;
  }
  if (opaqueStarts.has(specifier.getStart(sourceFile))) {
    return `${entryPoint.note}, but this declaration takes the whole module rather than naming what it uses, so the symbols cannot be checked here`;
  }
  const removed = boundNamesOf(specifier).filter((name) =>
    REMOVED_SYMBOLS.has(name)
  );
  return removed.length
    ? `\`${removed.join('`, `')}\` no longer exists anywhere, it went with the old benchmark API`
    : undefined;
}

function boundNamesOf(specifier: StringLiteral): string[] {
  return tsquery
    .query<ImportSpecifier | ExportSpecifier>(
      specifier.parent,
      'ImportSpecifier, ExportSpecifier'
    )
    .map((element) => (element.propertyName ?? element.name).text);
}

/**
 * `test.sequential()` / `describe.sequential()` and the `sequential` test
 * option are gone in v5. The replacement depends on whether the test inherits
 * concurrency from a suite or the config, so the agent decides rather than the
 * codemod.
 */
function detectSequentialUsage(
  filePath: string,
  sourceFile: SourceFile,
  unhandled: string[]
): void {
  // Both AST forms of a property key, and only in an options object handed to
  // a test or suite call. A loose `{ sequential: true }` is someone else's API.
  const optionKeys = tsquery
    .query(
      sourceFile,
      'PropertyAssignment > :matches(Identifier[name=sequential], StringLiteral[value=sequential])'
    )
    .filter((key) => {
      // PropertyAssignment < ObjectLiteralExpression < CallExpression.
      const call = key.parent?.parent?.parent;
      return (
        !!call &&
        ensureTypescript().isCallExpression(call) &&
        TEST_CALLEES.has(call.expression.getText(sourceFile).split('.')[0])
      );
    });
  const modifiers = tsquery
    .query<PropertyAccessExpression>(
      sourceFile,
      'PropertyAccessExpression:has(Identifier[name=sequential])'
    )
    .filter(
      (node) =>
        node.name.text === 'sequential' &&
        TEST_CALLEES.has(node.expression.getText(sourceFile))
    );
  const usages = [...optionKeys, ...modifiers];
  if (usages.length === 0) return;

  unhandled.push(
    `${filePath} uses \`sequential\`, which Vitest 5 removed. Replace \`test.sequential(...)\` / \`describe.sequential(...)\` with a plain \`test(...)\` / \`describe(...)\` when nothing makes them concurrent, and with the \`{ concurrent: false }\` option when they are opting out of a concurrent suite or a concurrent setting in the config.`
  );
}
