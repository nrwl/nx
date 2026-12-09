import {
  addDependenciesToPackageJson,
  applyChangesToString,
  formatFiles,
  generateFiles,
  GeneratorCallback,
  readProjectConfiguration,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { ensureTypescript } from '@nx/js/internal';
import { dirname, join, parse, relative } from 'path';

import { addImport } from '../../utils/ast-utils';
import { getInSourceVitestTestsTemplate } from '../../utils/get-in-source-vitest-tests-template';
import { getComponentTests } from './lib/get-component-tests';
import { NormalizedSchema, Schema } from './schema';
import { normalizeOptions } from './lib/normalize-options';
import { reactRouterDomVersion } from '../../utils/versions';
import { assertSupportedReactVersion } from '../../utils/assert-supported-react-version';
import type { TypescriptAst } from '@nx/devkit/internals/js';

export async function componentGenerator(host: Tree, schema: Schema) {
  assertSupportedReactVersion(host);

  const options = await normalizeOptions(host, schema);
  createComponentFiles(host, options);

  const tasks: GeneratorCallback[] = [];

  addExportsToBarrel(host, options);

  if (options.routing) {
    const routingTask = addDependenciesToPackageJson(
      host,
      { 'react-router-dom': reactRouterDomVersion },
      {},
      undefined,
      true
    );
    tasks.push(routingTask);
  }

  if (!options.skipFormat) {
    await formatFiles(host);
  }

  return runTasksInSerial(...tasks);
}

function createComponentFiles(host: Tree, options: NormalizedSchema) {
  const componentTests = getComponentTests(options);
  generateFiles(host, join(__dirname, './files'), options.directory, {
    ...options,
    componentTests,
    inSourceVitestTests: getInSourceVitestTestsTemplate(componentTests),
    isTs: options.fileExtensionType === 'ts',
    ext: options.fileExtension,
  });

  if (options.skipTests || options.inSourceTests) {
    host.delete(
      joinPathFragments(
        options.directory,
        `${options.fileName}.spec.${options.fileExtension}`
      )
    );
  }

  if (!options.hasStyles || !options.globalCss) {
    host.delete(
      join(options.directory, `${options.fileName}.${options.style}`)
    );
  }

  if (!options.hasStyles || options.globalCss) {
    host.delete(
      join(options.directory, `${options.fileName}.module.${options.style}`)
    );
  }
}

let tsModule: TypescriptAst;

function addExportsToBarrel(host: Tree, options: NormalizedSchema) {
  if (!tsModule) {
    tsModule = ensureTypescript();
  }
  const isApp =
    readProjectConfiguration(host, options.projectName).projectType ===
    'application';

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

export default componentGenerator;
