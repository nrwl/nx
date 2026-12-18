import { ensureTypescript } from '@nx/devkit/internals/ensure-typescript';
import { tsquery, type TypescriptAst } from '@nx/devkit/internals/typescript';
import type { TargetConfiguration } from '@nx/devkit/project-configuration';
import type { Tree } from '@nx/devkit/tree';
import { findNodes } from '@nx/js/internals/ast';
import type * as ts from 'typescript';
import { versions } from './versions';

export {
  storybookMajorVersion,
  getInstalledStorybookVersion,
} from './versions';

let tsModule: TypescriptAst;

export const Constants = {
  addonDependencies: ['@storybook/addons'],
  tsConfigExclusions: ['stories', '**/*.stories.ts'],
  pkgJsonScripts: {
    storybook: 'start-storybook -p 9001 -c .storybook',
  },
  jsonIndentLevel: 2,
  coreAddonPrefix: '@storybook/addon-',
};
type Constants = typeof Constants;

export const storybookFilePatterns = {
  stories: '**/*.stories.@(js|jsx|ts|tsx|mdx)',
  config: '.storybook/**/*',
  tsconfig: 'tsconfig.storybook.json',
};

export function getStorybookVersionToInstall(tree: Tree): string {
  return versions(tree).storybookVersion;
}

export function safeFileDelete(tree: Tree, path: string): boolean {
  if (tree.exists(path)) {
    tree.delete(path);
    return true;
  } else {
    return false;
  }
}

export type TsConfig = {
  extends: string;
  compilerOptions: ts.CompilerOptions;
  files?: string[];
  include?: string[];
  exclude?: string[];
  references?: Array<{ path: string }>;
};

export function dedupe(arr: string[]) {
  return Array.from(new Set(arr));
}

// `nx g --dry-run` sets this. The Storybook CLI writes to disk, so the migrate
// generators must not run it in a dry run.
export function isDryRun(): boolean {
  return process.env.NX_DRY_RUN === 'true';
}

export function findStorybookAndBuildTargetsAndCompiler(
  targets: { [targetName: string]: TargetConfiguration } | undefined
): {
  storybookBuildTarget?: string;
  storybookTarget?: string;
  ngBuildTarget?: string;
  viteBuildTarget?: string;
  otherBuildTarget?: string;
  compiler?: string;
} {
  const returnObject: {
    storybookBuildTarget?: string;
    storybookTarget?: string;
    ngBuildTarget?: string;
    viteBuildTarget?: string;
    otherBuildTarget?: string;
    compiler?: string;
  } = {};

  const arrayOfBuilders = [
    '@nx/js:swc',
    '@nx/js:tsc',
    '@nx/angular:ng-packagr-lite',
    '@nx/angular:package',
    '@nx/angular:webpack-browser',
    '@nx/esbuild:esbuild',
    '@nxext/vite:build',
    '@angular-devkit/build-angular:application',
    '@angular-devkit/build-angular:browser',
    '@angular-devkit/build-angular:browser-esbuild',
    '@angular/build:application',
  ];

  for (const target in targets) {
    const executor = targets[target].executor;
    if (executor && arrayOfBuilders.includes(executor)) {
      if (
        targets[target].executor === '@angular-devkit/build-angular:browser' ||
        targets[target].executor ===
          '@angular-devkit/build-angular:browser-esbuild' ||
        targets[target].executor ===
          '@angular-devkit/build-angular:application' ||
        targets[target].executor === '@angular/build:application'
      ) {
        /**
         * Only the official Angular application/browser builders. The
         * '@nx/angular:*' executors (ng-packagr-lite and friends) do not
         * support styles and extra options, so a project on one of those is
         * better served by build-storybook, which can carry those options.
         */
        returnObject.ngBuildTarget = target;
      } else if (executor.includes('vite')) {
        returnObject.viteBuildTarget = target;
      } else {
        returnObject.otherBuildTarget = target;
      }
      returnObject.compiler = targets[target].options?.compiler;
    } else if (
      targets[target].executor === '@storybook/angular:start-storybook'
    ) {
      returnObject.storybookTarget = target;
    } else if (
      targets[target].executor === '@storybook/angular:build-storybook'
    ) {
      returnObject.storybookBuildTarget = target;
    } else if (targets[target].options?.compiler) {
      returnObject.otherBuildTarget = target;
      returnObject.compiler = targets[target].options?.compiler;
    }
  }

  return returnObject;
}

export function isTheFileAStory(tree: Tree, path: string): boolean {
  const ext = path.slice(path.lastIndexOf('.'));
  let fileIsStory = false;
  if (ext === '.tsx' || ext === '.ts') {
    const file = getTsSourceFile(tree, path);
    const importArray = findNodes(file, [
      tsModule.SyntaxKind.ImportDeclaration,
    ]);
    let nodeContainsStorybookImport = false;
    let nodeContainsStoryImport = false;
    importArray.forEach((importNode: ts.Node) => {
      const importPath = findNodes(importNode, [
        tsModule.SyntaxKind.StringLiteral,
      ]);
      importPath.forEach((importPath: ts.Node) => {
        if (importPath.getText()?.includes('@storybook/')) {
          nodeContainsStorybookImport = true;
        }
      });
      const importSpecifiers = findNodes(importNode, [
        tsModule.SyntaxKind.ImportSpecifier,
        tsModule.SyntaxKind.NamespaceImport,
      ]);
      importSpecifiers.forEach((importSpecifier: ts.Node) => {
        if (
          importSpecifier.getText() === 'Story' ||
          importSpecifier.getText() === 'Meta' ||
          importSpecifier.getText() === 'storiesOf' ||
          importSpecifier.getText() === 'ComponentStory' ||
          importSpecifier.getText().includes('Storybook')
        ) {
          nodeContainsStoryImport = true;
        }
      });

      // We place this check within the loop, because we want the
      // import combination of Story from @storybook/*
      if (nodeContainsStorybookImport && nodeContainsStoryImport) {
        fileIsStory = true;
      }
    });
  } else {
    fileIsStory =
      (path.endsWith('.js') && path.endsWith('.stories.js')) ||
      (path.endsWith('.jsx') && path.endsWith('.stories.jsx'));
  }

  return fileIsStory;
}

export function getTsSourceFile(host: Tree, path: string): ts.SourceFile {
  const buffer = host.read(path);
  if (!buffer) {
    throw new Error(`Could not read TS file (${path}).`);
  }
  const content = buffer.toString();
  tsModule ??= ensureTypescript();
  const source = tsModule.createSourceFile(
    path,
    content,
    tsModule.ScriptTarget.Latest,
    true
  );

  return source;
}

/**
 * Reads the framework package from a Storybook main config's source without
 * running it. Returns undefined when the config doesn't name one literally.
 */
export function parseStorybookFramework(mainTsJs: string): string | undefined {
  const importDeclarations = tsquery.query(
    mainTsJs,
    'ImportDeclaration:has(ImportSpecifier:has([text="StorybookConfig"]))'
  )?.[0];

  if (!importDeclarations) {
    return parseFrameworkName(mainTsJs);
  }

  const storybookConfigImportPackage = tsquery.query(
    importDeclarations,
    'StringLiteral'
  )?.[0];

  const frameworkPackage = stringLiteralValue(storybookConfigImportPackage);

  if (frameworkPackage === '@storybook/core-common') {
    return parseFrameworkName(mainTsJs);
  }

  return frameworkPackage;
}

function parseFrameworkName(mainTsJs: string) {
  const frameworkPropertyAssignment = tsquery.query(
    mainTsJs,
    `PropertyAssignment:has(Identifier:has([text="framework"]))`
  )?.[0];

  if (!frameworkPropertyAssignment) {
    return undefined;
  }

  const propertyAssignments = tsquery.query(
    frameworkPropertyAssignment,
    `PropertyAssignment:has(Identifier:has([text="name"]))`
  );

  const namePropertyAssignment = propertyAssignments?.find((expression) => {
    return expression.getText().startsWith('name');
  });

  if (!namePropertyAssignment) {
    const storybookConfigImportPackage = tsquery.query(
      frameworkPropertyAssignment,
      'StringLiteral'
    )?.[0];
    return stringLiteralValue(storybookConfigImportPackage);
  }

  return stringLiteralValue(
    tsquery.query(namePropertyAssignment, `StringLiteral`)?.[0]
  );
}

function stringLiteralValue(node: { getText(): string } | undefined) {
  const value = node?.getText();
  return value?.slice(1, -1);
}
