import { joinPathFragments, normalizePath } from '@nx/devkit/utils';
import { updateJson, type Tree } from '@nx/devkit/generators';
import { relative } from 'node:path';
import { toSubpathExports } from '../../utils/entry-point';
import type { NormalizedGeneratorOptions } from '../schema';

export function addPackageExport(
  tree: Tree,
  options: NormalizedGeneratorOptions
): void {
  const packageJsonPath = joinPathFragments(
    options.libraryProject.root,
    'package.json'
  );
  const entryPointPath = normalizePath(
    relative(options.libraryProject.root, options.entryPointDestination)
  );
  const exportKey = `./${entryPointPath}`;

  updateJson(tree, packageJsonPath, (json) => {
    const exports = toSubpathExports(json.exports);
    if (Object.hasOwn(exports, exportKey)) {
      throw new Error(
        `The entry point "${exportKey}" already exists in "${packageJsonPath}".`
      );
    }

    json.exports = {
      ...exports,
      [exportKey]: `./${entryPointPath}/src/index.ts`,
    };
    return json;
  });
}
