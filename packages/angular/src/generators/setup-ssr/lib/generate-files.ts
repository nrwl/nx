import type { Tree } from '@nx/devkit/generators';
import { generateFiles, readProjectConfiguration } from '@nx/devkit/generators';
import { getProjectSourceRoot } from '@nx/js/internal';
import { join } from 'path';
import { getAppComponentInfo } from '../../utils/app-components-info';
import {
  getComponentType,
  getModuleTypeSeparator,
} from '../../utils/artifact-types';
import type { NormalizedGeneratorOptions } from '../schema';

export function generateSSRFiles(
  tree: Tree,
  options: NormalizedGeneratorOptions
) {
  const project = readProjectConfiguration(tree, options.project);
  if (!project.targets) {
    throw new Error(`The "${options.project}" project has no targets.`);
  }

  if (
    project.targets.server ||
    (options.isUsingApplicationBuilder &&
      project.targets.build.options?.server !== undefined)
  ) {
    // server has already been added
    return;
  }

  const pathToFiles = join(
    __dirname,
    '..',
    'files',
    options.isUsingApplicationBuilder || options.isRspack
      ? 'application-builder'
      : 'server-builder',
    options.standalone ? 'standalone-src' : 'ngmodule-src'
  );

  const sourceRoot = getProjectSourceRoot(project, tree);

  const componentType = getComponentType(tree);
  const appComponentInfo = getAppComponentInfo(
    tree,
    componentType ? `.${componentType}` : '',
    project
  );
  const moduleTypeSeparator = getModuleTypeSeparator(tree);

  generateFiles(tree, pathToFiles, sourceRoot, {
    ...options,
    appFileName: appComponentInfo.extensionlessFileName,
    appSymbolName: appComponentInfo.symbolName,
    moduleTypeSeparator,
    tpl: '',
  });
}
