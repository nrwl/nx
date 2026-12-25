import {
  addDependenciesToPackageJson,
  getDependencyVersionFromPackageJson,
  readJson,
  visitNotIgnoredFiles,
  type Tree,
} from '@nx/devkit';
import type { TypescriptAst } from '@nx/devkit/internal';
import { ensureTypescript } from '@nx/js/internal';
import { findCypressBelow } from '../../utils/assert-cypress-component-testing-support';

// Keep these versions pinned; versions.ts advances to later Angular versions.
const ANGULAR_22_2_VERSIONS: Record<string, string> = {
  '@angular/core': '~22.2.0',
  '@angular/animations': '~22.2.0',
  '@angular/common': '~22.2.0',
  '@angular/compiler': '~22.2.0',
  '@angular/compiler-cli': '~22.2.0',
  '@angular/elements': '~22.2.0',
  '@angular/forms': '~22.2.0',
  '@angular/language-service': '~22.2.0',
  '@angular/localize': '~22.2.0',
  '@angular/platform-browser': '~22.2.0',
  '@angular/platform-browser-dynamic': '~22.2.0',
  '@angular/platform-server': '~22.2.0',
  '@angular/router': '~22.2.0',
  '@angular/service-worker': '~22.2.0',
  '@angular/upgrade': '~22.2.0',
  '@angular/cli': '~22.2.0',
  '@angular/build': '~22.2.0',
  '@angular/pwa': '~22.2.0',
  '@angular/ssr': '~22.2.0',
  '@angular-devkit/build-angular': '~22.2.0',
  '@angular-devkit/core': '~22.2.0',
  '@angular-devkit/schematics': '~22.2.0',
  '@angular-devkit/architect': '~0.2202.0',
  '@angular-devkit/build-webpack': '~0.2202.0',
  '@schematics/angular': '~22.2.0',
  '@angular/aria': '~22.2.0',
  '@angular/cdk': '~22.2.0',
  '@angular/cdk-experimental': '~22.2.0',
  '@angular/google-maps': '~22.2.0',
  '@angular/material': '~22.2.0',
  '@angular/material-date-fns-adapter': '~22.2.0',
  '@angular/material-experimental': '~22.2.0',
  '@angular/material-luxon-adapter': '~22.2.0',
  '@angular/material-moment-adapter': '~22.2.0',
  'ng-packagr': '~22.2.0',
  'zone.js': '~0.16.2',
};
const MIN_CYPRESS_VERSION = '16.4.0';

const COMPONENT_TESTING_SPECIFIER =
  /^(@?cypress\/angular|@nx\/angular\/plugins\/component-testing$)/;
const MARKER_TEXT = /cypress\/angular|@nx\/angular\/plugins\/component-testing/;

let ts: TypescriptAst;

export default async function upgradeToAngular222(tree: Tree) {
  const componentTestingFiles = findComponentTestingFiles(tree);

  const reasons: string[] = [];
  const remedies: string[] = [];
  if (componentTestingFiles.length > 0) {
    const cypressReason = `Cypress component testing (${componentTestingFiles.join(', ')}) needs Cypress ${MIN_CYPRESS_VERSION} or higher to run with the webpack-dev-server 6 that Angular 22.2 installs (https://github.com/cypress-io/cypress/issues/34259)`;
    const declaredCypress = getDependencyVersionFromPackageJson(
      tree,
      'cypress'
    );
    if (!declaredCypress) {
      reasons.push(
        `${cypressReason}, and the root package.json doesn't declare Cypress`
      );
      remedies.push(
        `Move the Angular packages to 22.2 by hand once these component tests run on Cypress ${MIN_CYPRESS_VERSION} or higher.`
      );
    } else {
      const found = findCypressBelow(tree, MIN_CYPRESS_VERSION);
      if (found) {
        reasons.push(
          `${cypressReason}, and the workspace has Cypress ${found}`
        );
        remedies.push(
          `Update Cypress to ${MIN_CYPRESS_VERSION} or higher, then update the Angular packages to 22.2.`
        );
      }
    }
  }
  if (reasons.length > 0) {
    const nextSteps = [
      `Kept Angular 22.1. ${reasons.join('. ')}. ${remedies.join(' ')}`,
    ];
    return { nextSteps, agentContext: nextSteps };
  }

  const declared = readJson(tree, 'package.json');
  const { '@angular/core': core, ...others } = ANGULAR_22_2_VERSIONS;
  // `@angular/core` goes to `dependencies` when the root does not declare it.
  addDependenciesToPackageJson(
    tree,
    { '@angular/core': core },
    Object.fromEntries(
      Object.entries(others).filter(
        ([name]) =>
          declared.dependencies?.[name] || declared.devDependencies?.[name]
      )
    )
  );
}

// Shared support libraries and config helpers can hold the imports, so the
// whole workspace is scanned.
function findComponentTestingFiles(tree: Tree): string[] {
  const files: string[] = [];
  visitNotIgnoredFiles(tree, '.', (filePath) => {
    if (!/\.[cm]?[jt]sx?$/.test(filePath)) {
      return;
    }
    const content = tree.read(filePath, 'utf-8');
    if (content === null || !MARKER_TEXT.test(content)) {
      return;
    }
    if (
      readModuleSpecifiers(filePath, content).some((s) =>
        COMPONENT_TESTING_SPECIFIER.test(s)
      )
    ) {
      files.push(filePath);
    }
  });
  return files;
}

// Specifiers of `import`/`export ... from`, `import x = require()`,
// `import()` and `require()`.
function readModuleSpecifiers(filePath: string, content: string): string[] {
  ts ??= ensureTypescript();
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const specifiers: string[] = [];

  const visit = (node: import('typescript').Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExternalModuleReference(node) &&
      ts.isStringLiteral(node.expression)
    ) {
      specifiers.push(node.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteralLike(argument)) {
        specifiers.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return specifiers;
}
