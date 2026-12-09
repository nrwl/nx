import type { Tree } from '@nx/devkit/generators';
import { joinPathFragments, names } from '@nx/devkit/utils';
import { NormalizedNgRxFeatureStoreGeneratorOptions } from './normalize-options';
import { ensureTypescript } from '@nx/js/internal';

import { addGlobal } from '@nx/js';
import type { TypescriptAst } from '@nx/devkit/internals/js';

let tsModule: TypescriptAst;

export function addExportsToBarrel(
  tree: Tree,
  options: NormalizedNgRxFeatureStoreGeneratorOptions
): void {
  const indexFilePath = joinPathFragments(
    options.parentDirectory,
    '..',
    'index.ts'
  );
  const indexSourceText = tree.read(indexFilePath, 'utf-8');
  if (indexSourceText === null) {
    return;
  }

  if (!tsModule) {
    tsModule = ensureTypescript();
  }
  let sourceFile = tsModule.createSourceFile(
    indexFilePath,
    indexSourceText,
    tsModule.ScriptTarget.Latest,
    true
  );

  // Public API for the feature interfaces, selectors, and facade
  const { className, fileName } = names(options.name);
  const fileNameWithSubdir = options.subdirectory
    ? joinPathFragments(options.subdirectory, fileName)
    : fileName;
  const statePath = `./lib/${options.directory}/${fileNameWithSubdir}`;

  sourceFile = addGlobal(
    tree,
    sourceFile,
    indexFilePath,
    options.barrels
      ? `import * as ${className}Actions from '${statePath}.actions';`
      : `export * from '${statePath}.actions';`
  );
  sourceFile = addGlobal(
    tree,
    sourceFile,
    indexFilePath,
    options.barrels
      ? `import * as ${className}Feature from '${statePath}.reducer';`
      : `export * from '${statePath}.reducer';`
  );
  sourceFile = addGlobal(
    tree,
    sourceFile,
    indexFilePath,
    options.barrels
      ? `import * as ${className}Selectors from '${statePath}.selectors';`
      : `export * from '${statePath}.selectors';`
  );

  if (options.barrels) {
    sourceFile = addGlobal(
      tree,
      sourceFile,
      indexFilePath,
      `export { ${className}Actions, ${className}Feature, ${className}Selectors };`
    );
  }

  sourceFile = addGlobal(
    tree,
    sourceFile,
    indexFilePath,
    `export * from '${statePath}.models';`
  );

  if (options.facade) {
    sourceFile = addGlobal(
      tree,
      sourceFile,
      indexFilePath,
      `export * from '${statePath}.facade';`
    );
  }
}
