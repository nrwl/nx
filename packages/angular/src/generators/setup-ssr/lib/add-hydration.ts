import { joinPathFragments } from '@nx/devkit/utils';
import { readProjectConfiguration, type Tree } from '@nx/devkit/generators';
import { insertImport } from '@nx/js';
import { ensureTypescript, getProjectSourceRoot } from '@nx/js/internal';
import type { CallExpression, SourceFile } from 'typescript';
import {
  addProviderToAppConfig,
  addProviderToModule,
} from '../../../utils/nx-devkit/ast-utils';
import type { NormalizedGeneratorOptions } from '../schema';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;
let tsquery: typeof import('@nx/devkit/internals/utils').tsquery;

export function addHydration(tree: Tree, options: NormalizedGeneratorOptions) {
  const projectConfig = readProjectConfiguration(tree, options.project);
  const sourceRoot = getProjectSourceRoot(projectConfig, tree);

  if (!tsModule) {
    tsModule = ensureTypescript();
    tsquery = require('@nx/devkit/internals/utils').tsquery;
  }

  let pathToClientConfigFile: string;
  if (options.standalone) {
    pathToClientConfigFile = joinPathFragments(sourceRoot, 'app/app.config.ts');
  } else {
    pathToClientConfigFile = joinPathFragments(sourceRoot, 'app/app.module.ts');
    if (!tree.exists(pathToClientConfigFile)) {
      pathToClientConfigFile = joinPathFragments(
        sourceRoot,
        'app/app-module.ts'
      );
    }
  }

  const sourceText = tree.read(pathToClientConfigFile, 'utf-8');
  if (sourceText === null) {
    throw new Error(`Cannot find the file "${pathToClientConfigFile}".`);
  }
  let sourceFile = tsModule.createSourceFile(
    pathToClientConfigFile,
    sourceText,
    tsModule.ScriptTarget.Latest,
    true
  );

  const provideClientHydrationCallExpression = tsquery.query<CallExpression>(
    sourceFile,
    'ObjectLiteralExpression PropertyAssignment:has(Identifier[name=providers]) ArrayLiteralExpression CallExpression:has(Identifier[name=provideClientHydration])'
  )[0];
  if (provideClientHydrationCallExpression) {
    return;
  }

  const addImport = (
    source: SourceFile,
    symbolName: string,
    packageName: string,
    filePath: string,
    isDefault = false
  ): SourceFile => {
    return insertImport(
      tree,
      source,
      filePath,
      symbolName,
      packageName,
      isDefault
    );
  };

  sourceFile = addImport(
    sourceFile,
    'provideClientHydration',
    '@angular/platform-browser',
    pathToClientConfigFile
  );
  sourceFile = addImport(
    sourceFile,
    'withEventReplay',
    '@angular/platform-browser',
    pathToClientConfigFile
  );

  const provider = 'provideClientHydration(withEventReplay())';
  if (options.standalone) {
    addProviderToAppConfig(tree, pathToClientConfigFile, provider);
  } else {
    addProviderToModule(tree, sourceFile, pathToClientConfigFile, provider);
  }
}
