import {
  getDependencyVersionFromPackageJson,
  joinPathFragments,
  updateJson,
  type Tree,
} from '@nx/devkit';
import type { PackageJsonDependencySection } from '@nx/devkit/internal';
import { validRange } from 'semver';
import { getAngularPeerDependencyRange } from '../../utils/version-utils';
import type { NormalizedGeneratorOptions } from '../schema';

const dependencySections: PackageJsonDependencySection[] = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
];

export function addAngularCommonPeerDependency(
  tree: Tree,
  options: NormalizedGeneratorOptions
): void {
  updateJson(
    tree,
    joinPathFragments(options.libraryProject.root, 'package.json'),
    (json) => {
      if (
        dependencySections.some((section) => json[section]?.['@angular/common'])
      ) {
        return json;
      }

      // A catalog might not list @angular/common, so write the resolved range.
      const coreRange = getDependencyVersionFromPackageJson(
        tree,
        '@angular/core',
        json,
        dependencySections
      );
      json.peerDependencies = {
        ...json.peerDependencies,
        '@angular/common':
          coreRange && validRange(coreRange)
            ? coreRange
            : getAngularPeerDependencyRange(tree),
      };
      return json;
    }
  );
}
