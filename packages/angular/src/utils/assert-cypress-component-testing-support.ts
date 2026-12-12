import {
  getDependencyVersionFromPackageJson,
  type Tree,
} from '@nx/devkit/generators';
import {
  getNpmAliasRange,
  getResolvedPackageVersion,
  getSatisfyingInstalledPackageVersion,
} from '@nx/devkit/internals/utils';
import { coerce, gte, lt, subset, validRange } from 'semver';

const minCypressVersion = '15.20.1';
const minWebpackDevServer6CypressVersion = '16.4.0';

/**
 * Asserts the workspace's Cypress version can run Component Testing against its
 * Angular version. Must be called after `@nx/cypress` has been ensured.
 */
export function assertCypressComponentTestingSupport(tree: Tree): void {
  const angularVersion = getResolvedPackageVersion(tree, '@angular/core');
  // Cypress loads webpack-dev-server from build-angular, so its version decides
  // this check. Angular core stands in when build-angular isn't declared.
  const buildAngularVersion =
    getResolvedPackageVersion(tree, '@angular-devkit/build-angular') ??
    angularVersion;
  if (
    buildAngularVersion &&
    gte(coerce(buildAngularVersion)?.version ?? buildAngularVersion, '22.2.0')
  ) {
    const found = findCypressBelow(tree, minWebpackDevServer6CypressVersion);
    if (found) {
      throw new Error(
        `Cypress Component Testing with Angular 22.2 and higher requires Cypress ${minWebpackDevServer6CypressVersion} or higher. ` +
          `Found Cypress ${found}. Earlier Cypress versions reject the webpack-dev-server 6 that @angular-devkit/build-angular 22.2 and higher installs. ` +
          `Please upgrade Cypress. ` +
          `See https://github.com/cypress-io/cypress/issues/34259.`
      );
    }
    return;
  }

  if (!angularVersion) {
    return;
  }
  // A prerelease of 22.1 counts as 22.1.
  const angularRelease = coerce(angularVersion)?.version ?? angularVersion;
  if (lt(angularRelease, '22.1.0')) {
    return;
  }

  const found = findCypressBelow(tree, minCypressVersion);
  if (found) {
    throwForUnsupportedCypress(found);
  }
}

/**
 * Returns the installed Cypress version, or the declared one when nothing
 * satisfying is installed, if it cannot reach `floor`; `null` otherwise.
 *
 * A satisfying install decides. Without one, only a range capped below the
 * floor fails: `^15.17.0` installs 15.20.1+, so its lower bound cannot be
 * compared. An `npm:` alias is judged by its range. Declarations that are
 * not ranges (`latest`, `file:`) are not gated.
 * When Cypress is not declared, the generators install `cypressVersion`.
 */
export function findCypressBelow(tree: Tree, floor: string): string | null {
  const declaredCypressVersion = getDependencyVersionFromPackageJson(
    tree,
    'cypress'
  );
  const installedCypressVersion = declaredCypressVersion
    ? getSatisfyingInstalledPackageVersion(
        tree,
        'cypress',
        declaredCypressVersion
      )
    : null;
  if (installedCypressVersion) {
    const release =
      coerce(installedCypressVersion)?.version ?? installedCypressVersion;
    return lt(release, floor) ? installedCypressVersion : null;
  }

  // Required only here: @nx/cypress is an optional peer, and the Angular 22.2
  // migration calls this without it once Cypress is declared.
  const range = declaredCypressVersion
    ? (getNpmAliasRange(declaredCypressVersion) ?? declaredCypressVersion)
    : (require('@nx/cypress/internal') as typeof import('@nx/cypress/internal'))
        .cypressVersion;
  return validRange(range) && subset(range, `<${floor}`)
    ? (declaredCypressVersion ?? range)
    : null;
}

function throwForUnsupportedCypress(found: string): never {
  throw new Error(
    `Cypress Component Testing with Angular 22.1 and higher requires Cypress ${minCypressVersion} or higher. ` +
      `Found Cypress ${found}. Earlier Cypress versions can't load Angular's Babel 8 dependencies. ` +
      `Please upgrade Cypress. ` +
      `See https://github.com/cypress-io/cypress/issues/34461.`
  );
}
