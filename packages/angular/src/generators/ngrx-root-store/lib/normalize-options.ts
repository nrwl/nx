import type { Tree } from '@nx/devkit/generators';
import { checkAndCleanWithSemver } from '@nx/devkit/internals/utils';
import {
  getDependencyVersionFromPackageJson,
  readProjectConfiguration,
} from '@nx/devkit/generators';
import { joinPathFragments, names } from '@nx/devkit/utils';
import { rxjsVersion as defaultRxjsVersion } from '../../../utils/versions';
import type { Schema } from '../schema';
import { isNgStandaloneApp } from '../../../utils/nx-devkit/ast-utils';
import { getProjectSourceRoot } from '@nx/js/internal';

export type NormalizedNgRxRootStoreGeneratorOptions = Schema & {
  parent: string;
  directory: string;
  rxjsVersion: string;
};

export function normalizeOptions(
  tree: Tree,
  options: Schema
): NormalizedNgRxRootStoreGeneratorOptions {
  let rxjsVersion: string;
  try {
    const rxjsVersionFromPackageJson = getDependencyVersionFromPackageJson(
      tree,
      'rxjs',
      'package.json',
      ['dependencies']
    );
    if (!rxjsVersionFromPackageJson) {
      throw new Error('The "rxjs" dependency is not installed.');
    }
    rxjsVersion = checkAndCleanWithSemver(
      tree,
      'rxjs',
      rxjsVersionFromPackageJson
    );
  } catch {
    rxjsVersion = checkAndCleanWithSemver(tree, 'rxjs', defaultRxjsVersion);
  }

  const project = readProjectConfiguration(tree, options.project);
  const isStandalone = isNgStandaloneApp(tree, options.project);
  const sourceRoot = getProjectSourceRoot(project, tree);
  const appConfigPath = joinPathFragments(sourceRoot, 'app/app.config.ts');
  if (!project.targets) {
    throw new Error(`The project "${options.project}" has no targets.`);
  }
  let appMainPath =
    project.targets.build.options.main ?? project.targets.build.options.browser;
  if (!appMainPath) {
    appMainPath = joinPathFragments(sourceRoot, 'main.ts');
  }

  /** If NgModule App
   * -> Use App Module
   * If Standalone
   * -> Check Config File exists (v16+)
   * --> If so, use that
   * --> If not, use main.ts
   */
  let ngModulePath = joinPathFragments(sourceRoot, 'app/app.module.ts');
  if (!tree.exists(ngModulePath)) {
    ngModulePath = joinPathFragments(sourceRoot, 'app/app-module.ts');
  }
  const parent =
    !isStandalone && tree.exists(ngModulePath)
      ? ngModulePath
      : tree.exists(appConfigPath)
        ? appConfigPath
        : appMainPath;

  options.directory = options.directory ?? '+state';

  return {
    ...options,
    parent,
    directory: names(options.directory).fileName,
    rxjsVersion,
  };
}
