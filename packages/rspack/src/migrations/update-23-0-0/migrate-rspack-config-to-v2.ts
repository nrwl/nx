import {
  type Tree,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit/generators';
import { ensureTypescript, tsquery } from '@nx/devkit/internals/utils';
import { type TypescriptAst } from '@nx/devkit/internals/js';
import type * as ts from 'typescript';

let tsModule: TypescriptAst;

// Rewrite rspack.config.{js,ts,mjs,cjs} for @rspack/core@2:
// - output.libraryTarget → output.library.type
// - experiments.css: true dropped (default in v2); :false replaced with a comment
// - module federation configs get lazyCompilation: false (rspack-cli@2 dev
//   mode enables it by default, which breaks federated remotes)
// See rspack.rs/guide/migration/rspack_1.x.
export default async function migrateRspackConfigToV2(tree: Tree) {
  const configFiles: string[] = [];
  visitNotIgnoredFiles(tree, '.', (filePath) => {
    if (
      filePath.endsWith('rspack.config.ts') ||
      filePath.endsWith('rspack.config.js') ||
      filePath.endsWith('rspack.config.mjs') ||
      filePath.endsWith('rspack.config.cjs')
    ) {
      configFiles.push(filePath);
    }
  });

  for (const configFile of configFiles) {
    const original = tree.read(configFile, 'utf-8');
    if (!original) continue;
    let next = rewriteLibraryTarget(original);
    next = rewriteExperimentsCss(next);
    next = disableLazyCompilationForModuleFederation(next);
    if (next !== original) {
      tree.write(configFile, next);
    }
  }

  await formatFiles(tree);
}

interface SourceEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyEdits(source: string, edits: SourceEdit[]): string {
  if (edits.length === 0) return source;
  // Apply back-to-front so earlier edits don't shift later offsets.
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  return sorted.reduce(
    (acc, e) => acc.slice(0, e.start) + e.replacement + acc.slice(e.end),
    source
  );
}

function getPropertyName(prop: ts.PropertyAssignment): string | undefined {
  tsModule ??= ensureTypescript();
  const name = prop.name;
  if (tsModule.isIdentifier(name)) return name.text;
  if (
    tsModule.isStringLiteral(name) ||
    tsModule.isNoSubstitutionTemplateLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

function isInsideObjectKeyed(
  prop: ts.PropertyAssignment,
  parentKey: string
): boolean {
  tsModule ??= ensureTypescript();
  const objLiteral = prop.parent;
  if (!objLiteral || !tsModule.isObjectLiteralExpression(objLiteral))
    return false;
  const containingProp = objLiteral.parent;
  if (!containingProp || !tsModule.isPropertyAssignment(containingProp))
    return false;
  return getPropertyName(containingProp) === parentKey;
}

export function rewriteLibraryTarget(source: string): string {
  tsModule ??= ensureTypescript();
  if (!source.includes('libraryTarget')) return source;

  const sourceFile = tsquery.ast(source);
  const edits: SourceEdit[] = [];

  const visit = (node: ts.Node) => {
    if (
      tsModule.isPropertyAssignment(node) &&
      getPropertyName(node) === 'libraryTarget' &&
      isInsideObjectKeyed(node, 'output') &&
      isStringLikeInitializer(node.initializer)
    ) {
      const valueText = node.initializer.getText(sourceFile);
      edits.push({
        start: node.getStart(sourceFile),
        end: node.getEnd(),
        replacement: `library: { type: ${valueText} }`,
      });
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);

  return applyEdits(source, edits);
}

function isStringLikeInitializer(
  node: ts.Expression
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  tsModule ??= ensureTypescript();
  return (
    tsModule.isStringLiteral(node) ||
    tsModule.isNoSubstitutionTemplateLiteral(node)
  );
}

// rspack-cli@2 dev mode enables lazyCompilation unless the config sets it
// explicitly, and lazy-compiled dynamic imports break module federation
// remotes. Insert `lazyCompilation: false` into plain-object configs that use
// module federation. Compose-style configs (withModuleFederation) are handled
// at runtime by withModuleFederation itself.
export function disableLazyCompilationForModuleFederation(
  source: string
): string {
  tsModule ??= ensureTypescript();
  if (
    !source.includes('NxModuleFederationPlugin') &&
    !source.includes('ModuleFederationPlugin')
  ) {
    return source;
  }
  if (source.includes('lazyCompilation')) return source;

  const sourceFile = tsquery.ast(source);
  const edits: SourceEdit[] = [];

  const insertIntoObject = (obj: ts.ObjectLiteralExpression) => {
    const start = obj.getStart(sourceFile) + 1;
    edits.push({
      start,
      end: start,
      replacement:
        '\n  // rspack-cli dev mode defaults this on; it breaks module federation.\n  lazyCompilation: false,',
    });
  };

  const visit = (node: ts.Node) => {
    // export default { ... }
    if (
      tsModule.isExportAssignment(node) &&
      tsModule.isObjectLiteralExpression(node.expression)
    ) {
      insertIntoObject(node.expression);
      return;
    }
    // module.exports = { ... }
    if (
      tsModule.isBinaryExpression(node) &&
      node.operatorToken.kind === tsModule.SyntaxKind.EqualsToken &&
      tsModule.isObjectLiteralExpression(node.right) &&
      node.left.getText(sourceFile) === 'module.exports'
    ) {
      insertIntoObject(node.right);
      return;
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);

  return applyEdits(source, edits);
}

// `experiments.css: true` is left for the companion AI-prompt migration
// `rewrite-experiments-css-to-module-rules` to handle.
export function rewriteExperimentsCss(source: string): string {
  tsModule ??= ensureTypescript();
  if (!/\bcss\s*:/.test(source)) return source;

  const sourceFile = tsquery.ast(source);
  const edits: SourceEdit[] = [];

  const visit = (node: ts.Node) => {
    if (
      tsModule.isPropertyAssignment(node) &&
      getPropertyName(node) === 'css' &&
      isInsideObjectKeyed(node, 'experiments') &&
      node.initializer.kind === tsModule.SyntaxKind.FalseKeyword
    ) {
      // Delete the property + its trailing comma and newline so the
      // surrounding object literal stays well-formed.
      let endOfRemoval = node.getEnd();
      const trailingText = source.slice(endOfRemoval);
      const trailingMatch = trailingText.match(/^\s*,?\s*\r?\n/);
      if (trailingMatch) {
        endOfRemoval += trailingMatch[0].length;
      }
      let startOfRemoval = node.getStart(sourceFile);
      const lineStart = source.lastIndexOf('\n', startOfRemoval - 1) + 1;
      if (source.slice(lineStart, startOfRemoval).trim() === '') {
        startOfRemoval = lineStart;
      }
      edits.push({ start: startOfRemoval, end: endOfRemoval, replacement: '' });
    }
    tsModule.forEachChild(node, visit);
  };
  visit(sourceFile);

  return applyEdits(source, edits);
}
