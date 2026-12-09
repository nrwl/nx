import type { ExecutorContext } from '@nx/devkit/executors';
import {
  createTmpTsConfig,
  DependentBuildableProjectNode,
} from '@nx/js/internal';
import { NgPackagr } from 'ng-packagr';
import { join, resolve } from 'path';
import {
  createLibraryExecutor,
  type NormalizedLibraryExecutorOptions,
} from '../package/package.impl';
import { warnOnDeprecatedNgPackagrExecutor } from '../utilities/ng-packagr/deprecation';
import { parseRemappedTsConfigAndMergeDefaults } from '../utilities/typescript';
import { getNgPackagrInstance } from './ng-packagr-adjustments/ng-packagr';

async function initializeNgPackgrLite(
  options: NormalizedLibraryExecutorOptions,
  context: ExecutorContext,
  projectDependencies: DependentBuildableProjectNode[],
  projectRoot: string
): Promise<NgPackagr> {
  warnOnDeprecatedNgPackagrExecutor(
    '@nx/angular:ng-packagr-lite',
    context.projectName,
    context.root
  );
  const ngPackagr = await getNgPackagrInstance();
  ngPackagr.forProject(resolve(context.root, options.project));

  if (options.tsConfig) {
    const remappedTsConfigFilePath = createTmpTsConfig(
      join(context.root, options.tsConfig),
      context.root,
      projectRoot,
      projectDependencies
    );
    const tsConfig = await parseRemappedTsConfigAndMergeDefaults(
      context.root,
      options.tsConfig,
      remappedTsConfigFilePath
    );
    ngPackagr.withTsConfig(tsConfig);
  }

  return ngPackagr;
}

export const ngPackagrLiteExecutor = createLibraryExecutor(
  initializeNgPackgrLite
);

export default ngPackagrLiteExecutor;
