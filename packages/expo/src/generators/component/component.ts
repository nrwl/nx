import type * as ts from 'typescript';
import { ensureTypescript } from '@nx/devkit/internals/utils';
import { type TypescriptAst } from '@nx/devkit/internals/js';
import { Schema } from './schema';
import {
  applyChangesToString,
  formatFiles,
  generateFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { NormalizedSchema, normalizeOptions } from './lib/normalize-options';
import { addImport } from './lib/add-import';
import { dirname, join, parse, relative } from 'path';
import { getProjectType } from '@nx/js/internal';
import { assertSupportedExpoVersion } from '../../utils/versions';

let tsModule: TypescriptAst;

export async function expoComponentGenerator(host: Tree, schema: Schema) {
  assertSupportedExpoVersion(host);

  const options = await normalizeOptions(host, schema);
  createComponentFiles(host, options);

  addExportsToBarrel(host, options);

  if (options.skipFormat) {
    await formatFiles(host);
  }
}

function createComponentFiles(host: Tree, options: NormalizedSchema) {
  generateFiles(
    host,
    join(__dirname, './files', options.fileExtensionType),
    options.directory,
    {
      ...options,
      ext: options.fileExtension,
    }
  );

  if (options.skipTests) {
    host.delete(
      joinPathFragments(
        options.directory,
        `${options.fileName}.spec.${options.fileExtension}`
      )
    );
  }
}

function addExportsToBarrel(host: Tree, options: NormalizedSchema) {
  tsModule ??= ensureTypescript();
  const proj = readProjectConfiguration(host, options.projectName);
  const isApp =
    getProjectType(host, proj.root, proj.projectType) === 'application';

  if (options.export && !isApp) {
    const indexFilePath = joinPathFragments(
      ...(options.projectSourceRoot
        ? [options.projectSourceRoot]
        : [options.projectRoot, 'src']),
      options.fileExtensionType === 'js' ? 'index.js' : 'index.ts'
    );

    const indexSource = host.read(indexFilePath, 'utf-8');
    if (indexSource === null) {
      return;
    }
    const indexSourceFile = tsModule.createSourceFile(
      indexFilePath,
      indexSource,
      tsModule.ScriptTarget.Latest,
      true
    );
    const relativePathFromIndex = getRelativeImportToFile(
      indexFilePath,
      options.filePath
    );
    const changes = applyChangesToString(
      indexSource,
      addImport(indexSourceFile, `export * from '${relativePathFromIndex}';`)
    );
    host.write(indexFilePath, changes);
  }
}

function getRelativeImportToFile(indexPath: string, filePath: string) {
  const { name, dir } = parse(filePath);
  const relativeDirToTarget = relative(dirname(indexPath), dir);
  return `./${joinPathFragments(relativeDirToTarget, name)}`;
}

export default expoComponentGenerator;
