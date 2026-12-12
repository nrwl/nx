import type { Tree } from '@nx/devkit/generators';
import { logger, stripIndents } from '@nx/devkit/utils';
import { readProjectConfiguration } from '@nx/devkit/generators';
import { ensureTypescript } from '@nx/js/internal';
import type { StringLiteral } from 'typescript';
import {
  locateLibraryBuilderEntryPoint,
  locateLibraryEntryPointFromDirectory,
  locateSecondaryNgPackageEntryPoint,
} from '../../utils/entry-point';
import { getRelativeImportToFile } from '../../utils/path';
import { usesLibraryBuilder } from '../../utils/project';
import type { NormalizedSchema } from '../schema';
import { findModuleFromOptions } from './module';

export function exportComponentInEntryPoint(
  tree: Tree,
  schema: NormalizedSchema
): void {
  if (!schema.export || schema.skipImport) {
    return;
  }

  const { root, projectType } = readProjectConfiguration(
    tree,
    schema.projectName
  );

  if (projectType === 'application') {
    return;
  }

  // A library using the library builder can still have ng-packagr secondary
  // entry points, which another target builds.
  const entryPointPath = usesLibraryBuilder(tree, schema.projectName)
    ? (locateSecondaryNgPackageEntryPoint(tree, schema.directory, root) ??
      locateLibraryBuilderEntryPoint(tree, schema.directory, root))
    : locateLibraryEntryPointFromDirectory(
        tree,
        schema.directory,
        root,
        schema.projectSourceRoot as string
      );
  if (!entryPointPath) {
    logger.warn(
      `Unable to determine whether the component should be exported in the library entry point file. ` +
        `The library's entry point file could not be found. Skipping exporting the component in the entry point file.`
    );

    return;
  }

  if (!schema.standalone) {
    let modulePath: string;
    try {
      modulePath = findModuleFromOptions(tree, schema, root);
    } catch (e) {
      modulePath = findModuleFromOptions(
        tree,
        {
          ...schema,
          moduleExt: '-module.ts',
          routingModuleExt: '-routing-module.ts',
        },
        root
      );
    }
    if (!shouldExportInEntryPoint(tree, entryPointPath, modulePath)) {
      return;
    }
  }

  const relativePathFromEntryPoint = getRelativeImportToFile(
    entryPointPath,
    schema.filePath
  );
  const updateEntryPointContent = stripIndents`${tree.read(
    entryPointPath,
    'utf-8'
  )}
    export * from '${relativePathFromEntryPoint}';`;

  tree.write(entryPointPath, updateEntryPointContent);
}

function shouldExportInEntryPoint(
  tree: Tree,
  entryPoint: string,
  modulePath: string
): boolean {
  if (!modulePath) {
    return false;
  }

  ensureTypescript();
  const { tsquery } = require('@nx/devkit/internals/utils');
  const moduleImportPath = getRelativeImportToFile(entryPoint, modulePath);
  const entryPointContent = tree.read(entryPoint, 'utf-8');
  const entryPointAst = tsquery.ast(entryPointContent);
  const moduleExport = tsquery.query(
    entryPointAst,
    `ExportDeclaration StringLiteral[value='${moduleImportPath}']`
  )[0] as StringLiteral;

  return Boolean(moduleExport);
}
