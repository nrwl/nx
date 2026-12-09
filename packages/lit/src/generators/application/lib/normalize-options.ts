import { Tree } from '@nx/devkit';
import { determineProjectNameAndRootOptions } from '@nx/devkit/internal';
import { getNpmScope } from '@nx/js/internal';
import { assertValidCustomElementName } from '../../../utils/custom-element-name';
import { NormalizedSchema, Schema } from '../schema';

/**
 * Resolves the same project name/root `@nx/web:application` derives from
 * `name` + `directory` (both use `determineProjectNameAndRootOptions`),
 * so the Lit files written after delegating land in the right place.
 */
export async function normalizeOptions(
  tree: Tree,
  options: Schema
): Promise<NormalizedSchema> {
  const {
    projectName,
    projectRoot: appProjectRoot,
    importPath,
  } = await determineProjectNameAndRootOptions(tree, {
    name: options.name,
    projectType: 'application',
    directory: options.directory,
  });

  const prefix = options.prefix ?? getNpmScope(tree) ?? 'app';
  assertValidCustomElementName(`${prefix}-root`, 'prefix');

  return {
    ...options,
    projectName,
    appProjectRoot,
    importPath,
    prefix,
    style: options.style ?? 'css',
    compiler: options.compiler ?? 'babel',
    unitTestRunner: options.unitTestRunner ?? 'vitest',
    e2eTestRunner: options.e2eTestRunner ?? 'playwright',
  };
}
