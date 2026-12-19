import type { GeneratorCallback, Tree } from 'nx/src/devkit-exports';
import type { PackageJson } from 'nx/src/utils/package-json';
import { join } from 'path';
import { clean, coerce, gt } from 'semver';
import { readJson, updateJson } from '../nx/devkit-exports/json';
import { output } from '../nx/devkit-exports/logger';
import { installPackagesTask } from '../tasks/install-packages-task';
// oxlint-disable-next-line no-restricted-imports -- nx/src/utils/catalog exists since nx 22.0.0, the whole supported range; swap to the nx/src/devkit-internals re-export in v25
import {
  getCatalogDependenciesFromPackageJson,
  getCatalogManager,
} from 'nx/src/utils/catalog';

const UNIDENTIFIED_VERSION = 'UNIDENTIFIED_VERSION';
const NON_SEMVER_TAGS: Record<string, number> = {
  '*': 2,
  [UNIDENTIFIED_VERSION]: 2,
  next: 1,
  latest: 0,
  previous: -1,
  legacy: -2,
};

function filterExistingDependencies(
  dependencies: Record<string, string>,
  existingAltDependencies: Record<string, string>
) {
  if (!existingAltDependencies) {
    return dependencies;
  }

  return Object.keys(dependencies ?? {})
    .filter((d) => !existingAltDependencies[d])
    .reduce((acc, d) => ({ ...acc, [d]: dependencies[d] }), {});
}

function cleanSemver(tree: Tree, version: string, packageName: string) {
  const manager = getCatalogManager(tree.root);
  if (manager?.isCatalogReference(version)) {
    const resolvedVersion = manager.resolveCatalogReference(
      tree,
      packageName,
      version
    );
    if (!resolvedVersion) {
      throw new Error(
        `Failed to resolve catalog reference '${version}' for package '${packageName}'`
      );
    }
    return clean(resolvedVersion) ?? coerce(resolvedVersion);
  }
  return clean(version) ?? coerce(version);
}

function isIncomingVersionGreater(
  tree: Tree,
  incomingVersion: string,
  existingVersion: string,
  packageName: string
) {
  // the existing version might be a catalog reference, so we need to resolve
  // it if that's the case
  let resolvedExistingVersion = existingVersion;
  const manager = getCatalogManager(tree.root);
  if (manager?.isCatalogReference(existingVersion)) {
    const resolved = manager.resolveCatalogReference(
      tree,
      packageName,
      existingVersion
    );
    if (!resolved) {
      // catalog is supported, but failed to resolve, we throw an error
      throw new Error(
        `Failed to resolve catalog reference '${existingVersion}' for package '${packageName}'`
      );
    }
    resolvedExistingVersion = resolved;
  }

  // if version is in the format of "latest", "next" or similar - keep it, otherwise try to parse it
  const incomingVersionCompareBy =
    incomingVersion in NON_SEMVER_TAGS
      ? incomingVersion
      : (cleanSemver(tree, incomingVersion, packageName)?.toString() ??
        UNIDENTIFIED_VERSION);
  const existingVersionCompareBy =
    resolvedExistingVersion in NON_SEMVER_TAGS
      ? resolvedExistingVersion
      : (cleanSemver(tree, resolvedExistingVersion, packageName)?.toString() ??
        UNIDENTIFIED_VERSION);

  if (
    incomingVersionCompareBy in NON_SEMVER_TAGS &&
    existingVersionCompareBy in NON_SEMVER_TAGS
  ) {
    return (
      NON_SEMVER_TAGS[incomingVersionCompareBy] >
      NON_SEMVER_TAGS[existingVersionCompareBy]
    );
  }

  if (
    incomingVersionCompareBy in NON_SEMVER_TAGS ||
    existingVersionCompareBy in NON_SEMVER_TAGS
  ) {
    return true;
  }

  const incomingSemver = cleanSemver(tree, incomingVersion, packageName);
  const existingSemver = cleanSemver(
    tree,
    resolvedExistingVersion,
    packageName
  );
  if (!incomingSemver || !existingSemver) {
    throw new TypeError(
      `Could not compare the versions of "${packageName}": ${incomingVersion} and ${resolvedExistingVersion}.`
    );
  }
  return gt(incomingSemver, existingSemver);
}

function updateExistingAltDependenciesVersion(
  tree: Tree,
  dependencies: Record<string, string>,
  existingAltDependencies: Record<string, string>,
  workspaceRootPath: string
) {
  return Object.keys(existingAltDependencies || {})
    .filter((d) => {
      if (!dependencies[d]) {
        return false;
      }

      const incomingVersion = dependencies[d];
      const existingVersion = existingAltDependencies[d];
      return isIncomingVersionGreater(
        tree,
        incomingVersion,
        existingVersion,
        d
      );
    })
    .reduce((acc, d) => ({ ...acc, [d]: dependencies[d] }), {});
}

function updateExistingDependenciesVersion(
  tree: Tree,
  dependencies: Record<string, string>,
  existingDependencies: Record<string, string> = {},
  workspaceRootPath: string
) {
  return Object.keys(dependencies)
    .filter((d) => {
      if (!existingDependencies[d]) {
        return true;
      }

      const incomingVersion = dependencies[d];
      const existingVersion = existingDependencies[d];

      return isIncomingVersionGreater(
        tree,
        incomingVersion,
        existingVersion,
        d
      );
    })
    .reduce((acc, d) => ({ ...acc, [d]: dependencies[d] }), {});
}

/**
 * Add Dependencies and Dev Dependencies to package.json
 *
 * For example:
 * ```typescript
 * addDependenciesToPackageJson(tree, { react: 'latest' }, { jest: 'latest' })
 * ```
 * This will **add** `react` and `jest` to the dependencies and devDependencies sections of package.json respectively.
 *
 * @param tree Tree representing file system to modify
 * @param dependencies Dependencies to be added to the dependencies section of package.json
 * @param devDependencies Dependencies to be added to the devDependencies section of package.json
 * @param packageJsonPath Path to package.json
 * @param keepExistingVersions If true, prevents existing dependencies from being bumped to newer versions
 * @returns Callback to install dependencies only if necessary, no-op otherwise
 */
export function addDependenciesToPackageJson(
  tree: Tree,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>,
  packageJsonPath: string = 'package.json',
  keepExistingVersions?: boolean
): GeneratorCallback {
  const currentPackageJson = readJson(tree, packageJsonPath);

  /** Dependencies to install that are not met in dev dependencies */
  let filteredDependencies = filterExistingDependencies(
    dependencies,
    currentPackageJson.devDependencies
  );
  /** Dev dependencies to install that are not met in dependencies */
  let filteredDevDependencies = filterExistingDependencies(
    devDependencies,
    currentPackageJson.dependencies
  );

  // filtered dependencies should consist of:
  // - dependencies of the same type that are not present
  // by default, filtered dependencies also include these (unless keepExistingVersions is true):
  // - dependencies of the same type that have greater version
  // - specified dependencies of the other type that have greater version and are already installed as current type
  filteredDependencies = {
    ...updateExistingDependenciesVersion(
      tree,
      filteredDependencies,
      currentPackageJson.dependencies,
      tree.root
    ),
    ...updateExistingAltDependenciesVersion(
      tree,
      devDependencies,
      currentPackageJson.dependencies,
      tree.root
    ),
  };
  filteredDevDependencies = {
    ...updateExistingDependenciesVersion(
      tree,
      filteredDevDependencies,
      currentPackageJson.devDependencies,
      tree.root
    ),
    ...updateExistingAltDependenciesVersion(
      tree,
      dependencies,
      currentPackageJson.devDependencies,
      tree.root
    ),
  };

  if (keepExistingVersions) {
    filteredDependencies = removeExistingDependencies(
      filteredDependencies,
      currentPackageJson.dependencies
    );
    filteredDevDependencies = removeExistingDependencies(
      filteredDevDependencies,
      currentPackageJson.devDependencies
    );
  } else {
    filteredDependencies = removeLowerVersions(
      tree,
      filteredDependencies,
      currentPackageJson.dependencies,
      tree.root
    );
    filteredDevDependencies = removeLowerVersions(
      tree,
      filteredDevDependencies,
      currentPackageJson.devDependencies,
      tree.root
    );
  }

  if (
    requiresAddingOfPackages(
      tree,
      currentPackageJson,
      filteredDependencies,
      filteredDevDependencies,
      tree.root
    )
  ) {
    const { catalogUpdates, directDependencies, directDevDependencies } =
      splitDependenciesByCatalogType(
        tree,
        filteredDependencies,
        filteredDevDependencies,
        packageJsonPath
      );
    writeCatalogDependencies(tree, catalogUpdates);
    writeDirectDependencies(
      tree,
      packageJsonPath,
      directDependencies,
      directDevDependencies
    );

    return (): void => {
      installPackagesTask(tree);
    };
  }
  return () => {};
}

interface DependencySplit {
  catalogUpdates: Array<{
    packageName: string;
    version: string;
    catalogName?: string;
  }>;
  directDependencies: Record<string, string>;
  directDevDependencies: Record<string, string>;
}

function splitDependenciesByCatalogType(
  tree: Tree,
  filteredDependencies: Record<string, string>,
  filteredDevDependencies: Record<string, string>,
  packageJsonPath: string
): DependencySplit {
  const allFilteredUpdates = {
    ...filteredDependencies,
    ...filteredDevDependencies,
  };
  const catalogUpdates: Array<{
    packageName: string;
    version: string;
    catalogName?: string;
  }> = [];
  let directDependencies = { ...filteredDependencies };
  let directDevDependencies = { ...filteredDevDependencies };

  const manager = getCatalogManager(tree.root);
  if (!manager) {
    return {
      catalogUpdates: [],
      directDependencies: filteredDependencies,
      directDevDependencies: filteredDevDependencies,
    };
  }

  const existingCatalogDeps = getCatalogDependenciesFromPackageJson(
    tree,
    packageJsonPath,
    manager
  );
  if (!existingCatalogDeps.size) {
    return {
      catalogUpdates: [],
      directDependencies: filteredDependencies,
      directDevDependencies: filteredDevDependencies,
    };
  }

  // Check filtered results for catalog references or existing catalog dependencies
  for (const [packageName, version] of Object.entries(allFilteredUpdates)) {
    if (!existingCatalogDeps.has(packageName)) {
      continue;
    }

    let catalogName = existingCatalogDeps.get(packageName)!;
    const catalogRef = catalogName ? `catalog:${catalogName}` : 'catalog:';

    try {
      manager.validateCatalogReference(tree, packageName, catalogRef);

      catalogUpdates.push({ packageName, version, catalogName });

      // Remove from direct updates since this will be handled via catalog
      delete directDependencies[packageName];
      delete directDevDependencies[packageName];
    } catch (error) {
      output.error({
        title: 'Invalid catalog reference',
        bodyLines: [
          `Invalid catalog reference "${catalogRef}" for package "${packageName}".`,
          error instanceof Error ? error.message : String(error),
        ],
      });
      throw new Error(
        `Could not update "${packageName}" to version "${version}". See above for more details.`
      );
    }
  }

  return { catalogUpdates, directDependencies, directDevDependencies };
}

function writeCatalogDependencies(
  tree: Tree,
  catalogUpdates: Array<{
    packageName: string;
    version: string;
    catalogName?: string;
  }>
): void {
  if (!catalogUpdates.length) {
    return;
  }

  const manager = getCatalogManager(tree.root);
  if (!manager) {
    throw new Error('Could not find a catalog manager for this workspace.');
  }
  manager.updateCatalogVersions(tree, catalogUpdates);
}

function writeDirectDependencies(
  tree: Tree,
  packageJsonPath: string,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>
): void {
  updateJson(tree, packageJsonPath, (json) => {
    json.dependencies = {
      ...(json.dependencies || {}),
      ...dependencies,
    };

    json.devDependencies = {
      ...(json.devDependencies || {}),
      ...devDependencies,
    };

    json.dependencies = sortObjectByKeys(json.dependencies);
    json.devDependencies = sortObjectByKeys(json.devDependencies);

    return json;
  });
}

/**
 * @returns The the incoming dependencies that are higher than the existing verions
 **/
function removeLowerVersions(
  tree: Tree,
  incomingDeps: Record<string, string>,
  existingDeps: Record<string, string>,
  workspaceRootPath: string
) {
  return Object.keys(incomingDeps).reduce<Record<string, string>>((acc, d) => {
    if (
      !existingDeps?.[d] ||
      isIncomingVersionGreater(tree, incomingDeps[d], existingDeps[d], d)
    ) {
      acc[d] = incomingDeps[d];
    }
    return acc;
  }, {});
}

function removeExistingDependencies(
  incomingDeps: Record<string, string>,
  existingDeps: Record<string, string>
): Record<string, string> {
  return Object.keys(incomingDeps).reduce<Record<string, string>>((acc, d) => {
    if (!existingDeps?.[d]) {
      acc[d] = incomingDeps[d];
    }
    return acc;
  }, {});
}

/**
 * Remove Dependencies and Dev Dependencies from package.json
 *
 * For example:
 * ```typescript
 * removeDependenciesFromPackageJson(tree, ['react'], ['jest'])
 * ```
 * This will **remove** `react` and `jest` from the dependencies and devDependencies sections of package.json respectively.
 *
 * @param dependencies Dependencies to be removed from the dependencies section of package.json
 * @param devDependencies Dependencies to be removed from the devDependencies section of package.json
 * @returns Callback to uninstall dependencies only if necessary. undefined is returned if changes are not necessary.
 */
export function removeDependenciesFromPackageJson(
  tree: Tree,
  dependencies: string[],
  devDependencies: string[],
  packageJsonPath: string = 'package.json'
): GeneratorCallback {
  const currentPackageJson = readJson(tree, packageJsonPath);

  if (
    requiresRemovingOfPackages(
      currentPackageJson,
      dependencies,
      devDependencies
    )
  ) {
    updateJson(tree, packageJsonPath, (json) => {
      if (json.dependencies) {
        for (const dep of dependencies) {
          delete json.dependencies[dep];
        }
        json.dependencies = sortObjectByKeys(json.dependencies);
      }
      if (json.devDependencies) {
        for (const devDep of devDependencies) {
          delete json.devDependencies[devDep];
        }
        json.devDependencies = sortObjectByKeys(json.devDependencies);
      }
      return json;
    });
  }
  return (): void => {
    installPackagesTask(tree);
  };
}

function sortObjectByKeys<T>(obj: T): T {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return obj;
  }
  return Object.entries(obj)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .reduce((result, [key, value]) => {
      return {
        ...result,
        [key]: value,
      };
    }, {}) as T;
}

/**
 * Verifies whether the given packageJson dependencies require an update
 * given the deps & devDeps passed in
 */
function requiresAddingOfPackages(
  tree: Tree,
  packageJsonFile: PackageJson,
  deps: Record<string, string>,
  devDeps: Record<string, string>,
  workspaceRootPath: string
): boolean {
  let needsDepsUpdate = false;
  let needsDevDepsUpdate = false;

  const dependencies = (packageJsonFile.dependencies =
    packageJsonFile.dependencies || {});
  const devDependencies = (packageJsonFile.devDependencies =
    packageJsonFile.devDependencies || {});

  if (Object.keys(deps).length > 0) {
    needsDepsUpdate = Object.keys(deps).some((entry) => {
      const incomingVersion = deps[entry];
      if (dependencies[entry]) {
        const existingVersion = dependencies[entry];
        return isIncomingVersionGreater(
          tree,
          incomingVersion,
          existingVersion,
          entry
        );
      }

      if (devDependencies[entry]) {
        const existingVersion = devDependencies[entry];
        return isIncomingVersionGreater(
          tree,
          incomingVersion,
          existingVersion,
          entry
        );
      }

      return true;
    });
  }

  if (Object.keys(devDeps).length > 0) {
    needsDevDepsUpdate = Object.keys(devDeps).some((entry) => {
      const incomingVersion = devDeps[entry];
      if (devDependencies[entry]) {
        const existingVersion = devDependencies[entry];
        return isIncomingVersionGreater(
          tree,
          incomingVersion,
          existingVersion,
          entry
        );
      }
      if (dependencies[entry]) {
        const existingVersion = dependencies[entry];

        return isIncomingVersionGreater(
          tree,
          incomingVersion,
          existingVersion,
          entry
        );
      }

      return true;
    });
  }

  return needsDepsUpdate || needsDevDepsUpdate;
}

/**
 * Verifies whether the given packageJson dependencies require an update
 * given the deps & devDeps passed in
 */
function requiresRemovingOfPackages(
  packageJsonFile: PackageJson,
  deps: string[],
  devDeps: string[]
): boolean {
  let needsDepsUpdate = false;
  let needsDevDepsUpdate = false;

  const dependencies = (packageJsonFile.dependencies =
    packageJsonFile.dependencies || {});
  const devDependencies = (packageJsonFile.devDependencies =
    packageJsonFile.devDependencies || {});

  if (deps.length > 0) {
    needsDepsUpdate = deps.some((entry) => dependencies[entry]);
  }

  if (devDeps.length > 0) {
    needsDevDepsUpdate = devDeps.some((entry) => devDependencies[entry]);
  }

  return needsDepsUpdate || needsDevDepsUpdate;
}

function getInstalledPackageModuleVersion(pkg: string): string {
  return require(join(pkg, 'package.json')).version;
}

/**
 * @description The version of Nx used by the workspace. Returns null if no version is found.
 */
export const NX_VERSION = getInstalledPackageModuleVersion('nx');
