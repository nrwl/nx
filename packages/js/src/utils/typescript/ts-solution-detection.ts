import type { JsonInput } from '@nx/devkit/internals/project-configuration';
import { FsTree } from '@nx/devkit/internals/tree';
import { readJson } from '@nx/devkit/json';
import { workspaceRoot } from '@nx/devkit/path';
import type { Tree } from '@nx/devkit/tree';
import { isUsingPackageManagerWorkspaces } from '../package-manager-workspaces';

export const TS_SOLUTION_SETUP_TSCONFIG_INPUT: JsonInput = {
  json: '{workspaceRoot}/tsconfig.json',
  fields: ['extends', 'files', 'include'],
};

export function isUsingTsSolutionSetup(tree?: Tree): boolean {
  tree ??= new FsTree(workspaceRoot, false);

  return (
    isUsingPackageManagerWorkspaces(tree) &&
    isWorkspaceSetupWithTsSolution(tree)
  );
}

/**
 * The TS solution setup requires:
 * - `tsconfig.base.json`: TS config with common compiler options needed by the
 *    majority of projects in the workspace. It's meant to be extended by other
 *    tsconfig files in the workspace to reuse them.
 * - `tsconfig.json`: TS solution config file that references all other projects
 *    in the repo. It shouldn't include any file and it's not meant to be
 *    extended or define any common compiler options.
 */
function isWorkspaceSetupWithTsSolution(tree: Tree): boolean {
  if (!tree.exists('tsconfig.base.json') || !tree.exists('tsconfig.json')) {
    return false;
  }

  const tsconfigJson = readJson(tree, 'tsconfig.json');
  if (tsconfigJson.extends !== './tsconfig.base.json') {
    return false;
  }

  /**
   * TS solution setup requires:
   * - One of `files` or `include` defined
   * - If set, they must be empty arrays
   *
   * Note: while the TS solution setup uses TS project references, in the initial
   * state of the workspace, where there are no projects, `references` is not
   * required to be defined.
   */
  if (
    (!tsconfigJson.files && !tsconfigJson.include) ||
    tsconfigJson.files?.length > 0 ||
    tsconfigJson.include?.length > 0
  ) {
    return false;
  }

  /**
   * TS solution setup requires:
   * - `compilerOptions.composite`: true
   * - `compilerOptions.declaration`: true or not set (default to true)
   */
  const baseTsconfigJson = readJson(tree, 'tsconfig.base.json');
  if (
    !baseTsconfigJson.compilerOptions ||
    !baseTsconfigJson.compilerOptions.composite ||
    baseTsconfigJson.compilerOptions.declaration === false
  ) {
    return false;
  }

  return true;
}
