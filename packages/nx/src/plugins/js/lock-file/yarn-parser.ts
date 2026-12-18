import {
  getHoistedPackageVersion,
  NormalizedPackageJson,
  yarnRootDependencyFields,
} from './utils/package-json';
import {
  RawProjectGraphDependency,
  validateDependency,
} from '../../../project-graph/project-graph-builder';
import { gt, Range, satisfies, valid, validRange } from 'semver';
import {
  DependencyType,
  ProjectGraph,
  ProjectGraphExternalNode,
  ProjectGraphProjectNode,
} from '../../../config/project-graph';
import { hashArray } from '../../../hasher/file-hasher';
import { sortObjectByKeys } from '../../../utils/object-sort';
import { CreateDependenciesContext } from '../../../project-graph/plugins';
import { getWorkspacePackagesFromGraph } from '../utils/get-workspace-packages-from-graph';
import type { parseSyml } from '../../../utils/yarn-syml';
import {
  getExternalNodes,
  type LockedVersionResolver,
} from './project-graph-pruning';

/**
 * Yarn
 * - Classic has resolved and integrity
 * - Berry has resolution, checksum, languageName and linkType
 */
type YarnDependency = {
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;

  // classic specific
  resolved?: string;
  integrity?: string;

  // berry specific
  resolution?: string;
  checksum?: string;
  languageName?: string;
  linkType?: 'soft' | 'hard';
};

let currentLockFileHash: string;
let cachedParsedLockFile: ReturnType<typeof parseSyml>;

function parseLockFile(lockFileContent: string, lockFileHash: string) {
  if (currentLockFileHash === lockFileHash) {
    return cachedParsedLockFile;
  }

  const { parseSyml } =
    require('../../../utils/yarn-syml') as typeof import('../../../utils/yarn-syml');

  const result = parseSyml(lockFileContent);
  cachedParsedLockFile = result;
  currentLockFileHash = lockFileHash;
  return result;
}

export function getYarnLockfileNodes(
  lockFileContent: string,
  lockFileHash: string,
  packageJson: NormalizedPackageJson,
  isBunLockb = false
): {
  nodes: Record<string, ProjectGraphExternalNode>;
  keyMap: Map<string, ProjectGraphExternalNode>;
} {
  const { __metadata, ...dependencies } = parseLockFile(
    lockFileContent,
    lockFileHash
  );

  const isBerry = !!__metadata;

  // yarn classic splits keys when parsing so we need to stich them back together
  const groupedDependencies = groupDependencies(dependencies, isBerry);

  return getNodes(groupedDependencies, packageJson, isBerry, isBunLockb);
}

export function getYarnLockedVersionResolver(
  lockFileContent: string,
  resolutions: Record<string, string> | undefined
): LockedVersionResolver {
  let keyMap: Map<string, ProjectGraphExternalNode> | undefined;
  return (packageName, range) => {
    // Other specifiers, such as an `npm:` alias, keep the version-based lookup.
    if (!validRange(range) || isResolutionTarget(resolutions, packageName)) {
      return undefined;
    }
    // Built lazily, since a manifest of locked versions never needs it.
    keyMap ??= getYarnLockfileNodes(
      lockFileContent,
      hashYarnLockFileContent(lockFileContent),
      { name: '', version: '' }
    ).keyMap;
    return getLockedNode(keyMap, packageName, range)?.data.version;
  };
}

// Pruning and the pruned lockfile's writer share one parse through this key.
function hashYarnLockFileContent(lockFileContent: string): string {
  return hashArray([lockFileContent]);
}

export function getYarnLockfileDependencies(
  lockFileContent: string,
  lockFileHash: string,
  ctx: CreateDependenciesContext,
  keyMap: Map<string, ProjectGraphExternalNode>
) {
  const { __metadata, ...dependencies } = parseLockFile(
    lockFileContent,
    lockFileHash
  );

  const isBerry = !!__metadata;

  // yarn classic splits keys when parsing so we need to stich them back together
  const groupedDependencies = groupDependencies(dependencies, isBerry);

  return getDependencies(groupedDependencies, ctx, keyMap);
}

function getPackageNameKeyPairs(keys: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  keys.split(', ').forEach((key) => {
    const packageName = key.slice(0, key.indexOf('@', 1));
    const keys = result.get(packageName);
    if (keys) {
      keys.add(key);
    } else {
      result.set(packageName, new Set([key]));
    }
  });
  return result;
}

function getNodes(
  dependencies: Record<string, YarnDependency>,
  packageJson: NormalizedPackageJson,
  isBerry: boolean,
  isBunLockb: boolean
): {
  nodes: Record<string, ProjectGraphExternalNode>;
  keyMap: Map<string, ProjectGraphExternalNode>;
} {
  const keyMap = new Map<string, ProjectGraphExternalNode>();
  const nodes: Map<string, Map<string, ProjectGraphExternalNode>> = new Map();
  const combinedDeps: Record<string, string> = Object.assign(
    {},
    ...yarnRootDependencyFields.map((field) => packageJson[field])
  );

  // @patch: descriptors are not their own nodes. Their checksum and resolution
  // are folded into the matching package node so a patch changes its hash.
  const patchesByPackage = new Map<string, YarnDependency[]>();

  Object.entries(dependencies).forEach(([keys, snapshot]) => {
    if (snapshot.linkType === 'soft') {
      return;
    }
    if (keys.includes('@patch:')) {
      for (const packageName of getPackageNameKeyPairs(keys).keys()) {
        const patches = patchesByPackage.get(packageName);
        if (patches) {
          patches.push(snapshot);
        } else {
          patchesByPackage.set(packageName, [snapshot]);
        }
      }
      return;
    }
    const nameKeyPairs = getPackageNameKeyPairs(keys);
    nameKeyPairs.forEach((keySet, packageName) => {
      const keysArray = Array.from(keySet);
      // use key relevant to the package name
      const [version, isAlias] = findVersion(
        packageName,
        keysArray[0],
        snapshot,
        isBerry
      );

      // use keys linked to the extracted package name
      keysArray.forEach((key) => {
        // we don't need to keep duplicates, we can just track the keys
        const existingNode = nodes.get(packageName)?.get(version);
        if (existingNode) {
          keyMap.set(key, existingNode);
          return;
        }

        const node: ProjectGraphExternalNode = {
          type: 'npm',
          name:
            version && !isAlias
              ? `npm:${packageName}@${version}`
              : `npm:${packageName}`,
          data: {
            version,
            packageName,
            hash:
              snapshot.integrity ||
              snapshot.checksum ||
              hashArray([packageName, version]),
          },
        };

        keyMap.set(key, node);
        // use actual version so we can detect it later based on npm package's version
        const mapKey =
          snapshot.version && version !== snapshot.version
            ? snapshot.version
            : version;
        const versionNodes = nodes.get(packageName);
        if (!versionNodes) {
          nodes.set(packageName, new Map([[mapKey, node]]));
        } else {
          versionNodes.set(mapKey, node);
        }
      });
    });
  });

  foldPatchIntoExternalNodeHashes(nodes, patchesByPackage);

  const externalNodes: Record<string, ProjectGraphExternalNode> = {};
  for (const [packageName, versionMap] of nodes.entries()) {
    // If there's only one version of a package, treat it as hoisted
    // This ensures deterministic hashing across environments for packages
    // like optional platform-specific dependencies (e.g., @nx/nx-darwin-arm64)
    const hoistedNode: ProjectGraphExternalNode | undefined =
      versionMap.size === 1
        ? versionMap.values().next().value
        : ((isBunLockb
            ? undefined
            : findRootLockedNode(
                packageName,
                versionMap,
                packageJson,
                keyMap
              )) ??
          findHoistedNode(
            packageName,
            versionMap,
            combinedDeps,
            packageJson.resolutions
          ));

    if (hoistedNode) {
      hoistedNode.name = `npm:${packageName}`;
    }

    versionMap.forEach((node) => {
      externalNodes[node.name] = node;
    });
  }
  return { nodes: externalNodes, keyMap };
}

function foldPatchIntoExternalNodeHashes(
  nodes: Map<string, Map<string, ProjectGraphExternalNode>>,
  patchesByPackage: Map<string, YarnDependency[]>
) {
  for (const [packageName, patches] of patchesByPackage) {
    const versionMap = nodes.get(packageName);
    if (!versionMap) {
      continue;
    }
    for (const [versionKey, node] of versionMap) {
      const seen = new Set<string>();
      const parts: string[] = [];
      const matching = patches
        .filter(
          (patch) =>
            !!patch.version &&
            (patch.version === versionKey ||
              patch.version === node.data.version)
        )
        .sort((a, b) => patchSortKey(a).localeCompare(patchSortKey(b)));
      for (const patch of matching) {
        const patchParts = [patch.checksum, patch.resolution].filter(
          (part): part is string => !!part
        );
        const id = patchParts.join('\0');
        if (!id || seen.has(id)) {
          continue;
        }
        seen.add(id);
        parts.push(...patchParts);
      }
      if (parts.length > 0) {
        node.data.hash = hashArray([node.data.hash, ...parts]);
      }
    }
  }
}

function patchSortKey(snapshot: YarnDependency): string {
  return `${snapshot.resolution ?? ''}\0${snapshot.checksum ?? ''}`;
}

// The root's own lockfile entry, when the root lists one range for the
// package. Yarn installs that version at the root on every machine. Bun can
// lock one range to two versions, so bun.lockb keys don't identify it.
function findRootLockedNode(
  packageName: string,
  versionMap: Map<string, ProjectGraphExternalNode>,
  packageJson: NormalizedPackageJson,
  keyMap: Map<string, ProjectGraphExternalNode>
): ProjectGraphExternalNode | undefined {
  const ranges = new Set(
    [
      packageJson.dependencies,
      packageJson.devDependencies,
      packageJson.optionalDependencies,
    ]
      .map((section) => section?.[packageName])
      .filter((range) => typeof range === 'string')
  );
  if (
    ranges.size !== 1 ||
    isResolutionTarget(packageJson.resolutions, packageName)
  ) {
    return;
  }
  const [range] = ranges;
  const node = getLockedNode(keyMap, packageName, range);
  return node && Array.from(versionMap.values()).includes(node)
    ? node
    : undefined;
}

// A selector's target is its last package name, e.g. `@scope/x` in
// `app@1.0.0/@scope/x@^2`. Yarn classic can also prefix it with `**/`.
const RESOLUTION_TARGET = /(?:^|\/)((?:@[^/@]+\/)?[^/@]+)(?:@[^/]*)?$/;

// A resolution can give a workspace another version than its range's lockfile
// entry, for example `"app/x": "1.0.0"`.
function isResolutionTarget(
  resolutions: Record<string, string> | undefined,
  packageName: string
): boolean {
  return Object.keys(resolutions ?? {}).some(
    (pattern) => RESOLUTION_TARGET.exec(pattern)?.[1] === packageName
  );
}

// Berry keys a registry range with its `npm:` protocol, Yarn classic without.
function getLockedNode(
  keyMap: Map<string, ProjectGraphExternalNode>,
  packageName: string,
  range: string
): ProjectGraphExternalNode | undefined {
  return (
    keyMap.get(`${packageName}@${range}`) ??
    keyMap.get(`${packageName}@npm:${range}`)
  );
}

function findHoistedNode(
  packageName: string,
  versionMap: Map<string, ProjectGraphExternalNode>,
  combinedDeps: Record<string, string>,
  resolutions: Record<string, string> | undefined
): ProjectGraphExternalNode | undefined {
  const rootVersionSpecifier = Object.hasOwn(combinedDeps, packageName)
    ? combinedDeps[packageName]
    : undefined;
  // node_modules differs between machines, so it names no bare node for a
  // package the root doesn't declare. Packages with path-keyed nodes, such as
  // tarballs, are an exception: imports find those only by the bare name. So
  // are resolution targets: pruning them falls back to the installed copy.
  if (
    !rootVersionSpecifier &&
    !isResolutionTarget(resolutions, packageName) &&
    !Array.from(versionMap).some(
      ([version, node]) => node.data.version !== version
    )
  ) {
    return;
  }
  const hoistedVersion = getHoistedVersion(packageName);
  if (hoistedVersion) {
    return versionMap.get(hoistedVersion);
  }
  if (!rootVersionSpecifier) {
    return;
  }
  const versions = Array.from(versionMap.keys()).sort((a, b) =>
    gt(a, b) ? -1 : 1
  );
  // take the highest version found
  if (rootVersionSpecifier === '*') {
    return versionMap.get(versions[0]);
  }
  // take version that satisfies the root version specifier
  let version = versions.find((v) => satisfies(v, rootVersionSpecifier));
  if (!version) {
    // try to find alias version
    version = versions.find(
      (v) =>
        versionMap.get(v)?.name === `npm:${packageName}@${rootVersionSpecifier}`
    );
  }
  if (!version) {
    // try to find tarball package
    version = versions.find((v) => versionMap.get(v)?.data.version !== v);
  }
  if (version) {
    return versionMap.get(version);
  }
}

function findVersion(
  packageName: string,
  key: string,
  snapshot: YarnDependency,
  isBerry: boolean
): [string, boolean] | [string] {
  const versionRange = key.slice(key.indexOf('@', 1) + 1);
  // check for alias packages
  const isAlias = isBerry
    ? snapshot.resolution && !snapshot.resolution.startsWith(`${packageName}@`)
    : versionRange.startsWith('npm:');

  if (isAlias) {
    return [versionRange, true];
  }
  // check for berry tarball packages
  if (
    isBerry &&
    snapshot.resolution &&
    // different registry would yield suffix following '::' which we don't need
    snapshot.resolution.split('::')[0] !==
      `${packageName}@npm:${snapshot.version}`
  ) {
    return [snapshot.resolution.slice(packageName.length + 1)];
  }

  if (
    !isBerry &&
    snapshot.resolved &&
    isTarballPackage(versionRange, snapshot)
  ) {
    return [snapshot.resolved];
  }
  // otherwise it's a standard version
  return [snapshot.version];
}

// check if snapshot represents tarball package
function isTarballPackage(
  versionRange: string,
  snapshot: YarnDependency
): boolean {
  // if resolved is missing it's internal link
  if (!snapshot.resolved) {
    return false;
  }
  // tarballs have no integrity
  if (snapshot.integrity) {
    return false;
  }
  try {
    new Range(versionRange);
    // range is a valid semver
    return false;
  } catch {
    // range is not a valid semver, it can be an npm tag or url part of a tarball
    return !!snapshot.version && !snapshot.resolved.includes(snapshot.version);
  }
}

function getHoistedVersion(packageName: string): string | undefined {
  const version = getHoistedPackageVersion(packageName);
  if (version) {
    return version;
  }
}

function getDependencies(
  dependencies: Record<string, YarnDependency>,
  ctx: CreateDependenciesContext,
  keyMap: Map<string, ProjectGraphExternalNode>
) {
  const projectGraphDependencies: RawProjectGraphDependency[] = [];
  Object.keys(dependencies).forEach((keys) => {
    const snapshot = dependencies[keys];
    keys.split(', ').forEach((key) => {
      const node = keyMap.get(key);
      if (node) {
        [snapshot.dependencies, snapshot.optionalDependencies].forEach(
          (section) => {
            if (section) {
              Object.entries(section).forEach(([name, versionRange]) => {
                let target =
                  keyMap.get(`${name}@npm:${versionRange}`) ||
                  keyMap.get(`${name}@${versionRange}`);
                if (!target) {
                  const shortRange = versionRange.replace(/^npm:/, '');
                  // for range like 'npm:*' the above will not be a match
                  if (shortRange === '*') {
                    const foundKey = Array.from(keyMap.keys()).find((k) =>
                      k.startsWith(`${name}@`)
                    );
                    if (foundKey) {
                      target = keyMap.get(foundKey);
                    }
                  } else if (shortRange.includes('||')) {
                    // when range is a union of ranges, we need to treat it as an array
                    const ranges = shortRange.split('||').map((r) => r.trim());
                    target = Object.values(keyMap).find((n) => {
                      return (
                        n.data.packageName === name &&
                        ranges.some((r) => satisfies(n.data.version, r))
                      );
                    })?.[1];
                  }
                }
                if (target) {
                  const dep: RawProjectGraphDependency = {
                    source: node.name,
                    target: target.name,
                    type: DependencyType.static,
                  };
                  validateDependency(dep, ctx);
                  projectGraphDependencies.push(dep);
                }
              });
            }
          }
        );
      }
    });
  });

  return projectGraphDependencies;
}

export function stringifyYarnLockfile(
  graph: ProjectGraph,
  rootLockFileContent: string,
  packageJson: NormalizedPackageJson,
  rootResolutions?: Record<string, string>
): string {
  const { stringifySyml } = require('../../../utils/yarn-syml');
  const { __metadata, ...dependencies } = parseLockFile(
    rootLockFileContent,
    hashYarnLockFileContent(rootLockFileContent)
  );
  const isBerry = !!__metadata;
  const workspaceModules = getWorkspacePackagesFromGraph(graph);

  const snapshots = mapSnapshots(
    dependencies,
    getExternalNodes(graph),
    packageJson,
    workspaceModules,
    isBerry,
    rootResolutions
  );

  if (isBerry) {
    // add root workspace package
    const workspacePackage = generateRootWorkspacePackage(packageJson);
    snapshots[workspacePackage.resolution] = workspacePackage;

    return (
      BERRY_LOCK_FILE_DISCLAIMER +
      stringifySyml({
        __metadata,
        ...sortObjectByKeys(snapshots),
      })
    );
  } else {
    const { stringify } = require('@yarnpkg/lockfile');
    return stringify(sortObjectByKeys(snapshots));
  }
}

function groupDependencies(
  dependencies: Record<string, YarnDependency>,
  isBerry: boolean
): Record<string, YarnDependency> {
  if (isBerry) {
    return dependencies;
  }
  let groupedDependencies: Record<string, YarnDependency>;
  const resolutionMap = new Map<string, Set<string>>();
  const snapshotMap = new Map<YarnDependency, Set<string>>();
  Object.entries(dependencies).forEach(([key, snapshot]) => {
    const resolutionKey = `${snapshot.resolved}${snapshot.integrity}`;
    const existingKeys = resolutionMap.get(resolutionKey);
    if (existingKeys) {
      existingKeys.add(key);
    } else {
      const keys = new Set([key]);
      resolutionMap.set(resolutionKey, keys);
      snapshotMap.set(snapshot, keys);
    }
  });
  groupedDependencies = {};
  snapshotMap.forEach((keys, snapshot) => {
    groupedDependencies[Array.from(keys).join(', ')] = snapshot;
  });
  return groupedDependencies;
}

function addPackageVersion(
  packageName: string,
  version: string,
  collection: Map<string, Set<string>>,
  isBerry?: boolean
) {
  let versions = collection.get(packageName);
  if (!versions) {
    versions = new Set();
    collection.set(packageName, versions);
  }
  versions.add(`${packageName}@${version}`);
  if (isBerry && !version.startsWith('npm:') && !version.startsWith('patch:')) {
    versions.add(`${packageName}@npm:${version}`);
  }
}

function mapSnapshots(
  rootDependencies: Record<string, YarnDependency>,
  nodes: Record<string, ProjectGraphExternalNode>,
  packageJson: NormalizedPackageJson,
  workspaceModules: Map<string, ProjectGraphProjectNode>,
  isBerry: boolean,
  rootResolutions?: Record<string, string>
): Record<string, YarnDependency> {
  // map snapshot to set of keys (e.g. `eslint@^7.0.0, eslint@npm:^7.0.0`)
  const snapshotMap: Map<YarnDependency, Set<string>> = new Map();
  // track all existing dependencies's keys
  const existingKeys = new Map<string, Set<string>>();
  const combinedDependencies = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
    ...packageJson.optionalDependencies,
    ...packageJson.peerDependencies,
  };
  const resolutions = {
    ...packageJson.resolutions,
  };

  // yarn classic splits keys when parsing so we need to stich them back together
  const groupedDependencies = groupDependencies(rootDependencies, isBerry);
  const keyIndex = buildYarnKeyIndex(groupedDependencies);
  const requestedKeys: Array<{
    key: string;
    version: string;
    snapshotKeys: Set<string>;
  }> = [];

  // collect snapshots and their matching keys
  Object.values(nodes).forEach((node) => {
    const foundOriginalKeys = findOriginalKeys(
      groupedDependencies,
      keyIndex,
      node,
      workspaceModules
    );
    if (!foundOriginalKeys) {
      throw new Error(
        `Original key(s) not found for "${node.data.packageName}@${node.data.version}" while pruning yarn.lock.`
      );
    }
    const [matchedKeys, snapshot] = foundOriginalKeys;
    const snapshotKeys = new Set(matchedKeys);
    snapshotMap.set(snapshot, snapshotKeys);

    // separately save keys that still exist
    [snapshot.dependencies, snapshot.optionalDependencies].forEach(
      (section) => {
        Object.entries(section || {}).forEach(([name, versionSpec]) =>
          addPackageVersion(name, versionSpec, existingKeys, isBerry)
        );
      }
    );

    // add package.json requested version to keys
    const requestedVersion = getPackageJsonVersion(
      combinedDependencies,
      node,
      workspaceModules
    );
    if (requestedVersion) {
      addPackageVersion(
        node.data.packageName,
        requestedVersion,
        existingKeys,
        isBerry
      );
      requestedKeys.push({
        key: isBerry
          ? reverseMapBerryKey(node, requestedVersion, snapshot)
          : `${node.data.packageName}@${requestedVersion}`,
        version: requestedVersion,
        snapshotKeys,
      });
    }
    const requestedResolutionsVersion = getPackageJsonVersion(
      resolutions,
      node,
      workspaceModules
    );
    if (requestedResolutionsVersion) {
      addPackageVersion(
        node.data.packageName,
        requestedResolutionsVersion,
        existingKeys,
        isBerry
      );
      const requestedKey = isBerry
        ? reverseMapBerryKey(node, requestedResolutionsVersion, snapshot)
        : `${node.data.packageName}@${requestedResolutionsVersion}`;
      if (!snapshotKeys.has(requestedKey)) {
        snapshotKeys.add(requestedKey);
      }
    }

    if (isBerry) {
      // look for patched versions
      const patch = findPatchedKeys(
        groupedDependencies,
        keyIndex,
        node,
        resolutions[node.data.packageName]
      );
      if (patch) {
        const [matchedKeys, snapshot] = patch;
        snapshotMap.set(snapshot, new Set(matchedKeys));
      }
    }
  });

  // Several kept versions can satisfy a range. The key goes only on the entry
  // the root lockfile locks it to, when that entry is kept and, in Yarn
  // Classic, satisfies the range. Otherwise it goes on each of them. So does
  // an exact version, which createPackageJson can write as a pin of the
  // installed version, and the range of a package a root resolution targets,
  // which pruning resolves without the lockfile.
  const withheldKeys: Array<[string, Set<string>]> = [];
  for (const { key: requestedKey, version, snapshotKeys } of requestedKeys) {
    const packageName = extractYarnKeyName(requestedKey);
    const lockedKeyExpr = keyIndex
      .get(packageName)
      ?.find((keyExpr) => keyExpr.split(', ').includes(requestedKey));
    const locked = lockedKeyExpr && groupedDependencies[lockedKeyExpr];
    if (
      valid(version) ||
      isResolutionTarget(rootResolutions, packageName) ||
      !locked ||
      !snapshotMap.has(locked) ||
      // Yarn Classic ignores a locked entry outside the range and resolves
      // the range again.
      (!isBerry && !satisfies(locked.version, version))
    ) {
      snapshotKeys.add(requestedKey);
    } else {
      withheldKeys.push([requestedKey, snapshotKeys]);
    }
  }

  // remove keys that match version ranges that have been pruned away
  snapshotMap.forEach((snapshotValue, snapshot) => {
    for (const key of snapshotValue.values()) {
      const packageName = key.slice(0, key.indexOf('@', 1));
      let normalizedKey = key;
      if (isBerry && key.includes('@patch:') && key.includes('#')) {
        const regEx = new RegExp(`@patch:${packageName}@(npm%3A)?(.*)$`);
        normalizedKey = key
          .slice(0, key.indexOf('#'))
          .replace(regEx, '@npm:$2');
      }
      const packageKeys = existingKeys.get(packageName);
      if (!packageKeys || !packageKeys.has(normalizedKey)) {
        snapshotValue.delete(key);
      }
    }
  });

  // Berry cannot read an entry without keys, and Classic drops it. An entry
  // the rule above left without any key keeps the requested key.
  for (const [requestedKey, snapshotKeys] of withheldKeys.filter(
    ([, keys]) => keys.size === 0
  )) {
    snapshotKeys.add(requestedKey);
  }

  // join mapped snapshots to lock json file
  const result: Record<string, YarnDependency> = {};
  snapshotMap.forEach((keysSet, snapshot) => {
    if (isBerry) {
      result[Array.from(keysSet).sort().join(', ')] = snapshot;
    } else {
      for (const key of keysSet.values()) {
        result[key] = snapshot;
      }
    }
  });

  return result;
}

function reverseMapBerryKey(
  node: ProjectGraphExternalNode,
  version: string,
  snapshot: YarnDependency
): string {
  // alias packages already have version
  if (version.startsWith('npm:') || version.startsWith('patch:')) {
    return `${node.data.packageName}@${version}`;
  }
  // check for berry tarball packages
  if (
    snapshot.resolution &&
    snapshot.resolution === `${node.data.packageName}@${version}`
  ) {
    return snapshot.resolution;
  }

  return `${node.data.packageName}@npm:${version}`;
}

function getPackageJsonVersion(
  dependencies: Record<string, string>,
  node: ProjectGraphExternalNode,
  workspaceModules: Map<string, ProjectGraphProjectNode>
): string | undefined {
  const { packageName, version } = node.data;
  if (workspaceModules.has(packageName)) {
    return `file:./workspace_modules/${packageName}`;
  }
  if (dependencies[packageName]) {
    const patchRegex = new RegExp(`^patch:${packageName}@(.*)|#.*$`);
    // extract the version from the patch or use the full version
    const versionRange =
      dependencies[packageName].match(patchRegex)?.[1] ||
      dependencies[packageName];
    if (versionRange === version || satisfies(version, versionRange)) {
      return dependencies[packageName];
    }
  }
}

function isStandardPackage(snapshot: YarnDependency, version: string): boolean {
  return snapshot.version === version;
}

function isBerryAlias(snapshot: YarnDependency, version: string): boolean {
  return !!snapshot.resolution && `npm:${snapshot.resolution}` === version;
}

function isClassicAlias(
  node: ProjectGraphExternalNode,
  keys: string[]
): boolean {
  return (
    node.data.version.startsWith('npm:') &&
    keys.some((k) => k === `${node.data.packageName}@${node.data.version}`)
  );
}

type YarnKeyIndex = Map<string, string[]>;

// Bucket grouped-dependency key expressions by the package names they contain
// so a node scans only its own name's entries (was O(nodes * allEntries)). A
// key like "foo@npm:1.0" indexes under "foo"; the inner match checks below are
// unchanged, so candidates are exactly the entries the old full scan would not
// have skipped and the result is identical.
function extractYarnKeyName(key: string): string {
  const at = key.indexOf('@', 1);
  return at === -1 ? key : key.slice(0, at);
}
function buildYarnKeyIndex(
  dependencies: Record<string, YarnDependency>
): YarnKeyIndex {
  const index: YarnKeyIndex = new Map();
  for (const keyExpr of Object.keys(dependencies)) {
    const seen = new Set<string>();
    for (const k of keyExpr.split(', ')) {
      const name = extractYarnKeyName(k);
      if (seen.has(name)) continue;
      seen.add(name);
      let bucket = index.get(name);
      if (!bucket) index.set(name, (bucket = []));
      bucket.push(keyExpr);
    }
  }
  return index;
}

function findOriginalKeys(
  dependencies: Record<string, YarnDependency>,
  keyIndex: YarnKeyIndex,
  node: ProjectGraphExternalNode,
  workspaceModules: Map<string, ProjectGraphProjectNode>
): [string[], YarnDependency] | undefined {
  for (const keyExpr of keyIndex.get(node.data.packageName) ?? []) {
    const snapshot = dependencies[keyExpr];
    const keys = keyExpr.split(', ');
    if (!keys.some((k) => k.startsWith(`${node.data.packageName}@`))) {
      continue;
    }
    if (
      keys.some(
        (k) =>
          workspaceModules.has(k) || workspaceModules.has(k.split('@file:')[0])
      )
    ) {
      const packageName = keys[0].split('@file:')[0];
      return [
        [`${packageName}@file:./workspace_modules/${packageName}`],
        snapshot,
      ];
    }
    if (
      isStandardPackage(snapshot, node.data.version) ||
      isBerryAlias(snapshot, node.data.version) ||
      isClassicAlias(node, keys)
    ) {
      return [keys, snapshot];
    }
    // tarball package
    if (
      snapshot.resolved === node.data.version ||
      snapshot.resolution === `${node.data.packageName}@${node.data.version}`
    ) {
      return [keys, snapshot];
    }
  }
}

function findPatchedKeys(
  dependencies: Record<string, YarnDependency>,
  keyIndex: YarnKeyIndex,
  node: ProjectGraphExternalNode,
  resolutionVersion: string
): [string[], YarnDependency] | void {
  for (const keyExpr of keyIndex.get(node.data.packageName) ?? []) {
    const snapshot = dependencies[keyExpr];
    const keys = keyExpr.split(', ');
    if (!keys[0].startsWith(`${node.data.packageName}@patch:`)) {
      continue;
    }
    if (keyExpr.includes('.yarn/patches')) {
      if (!resolutionVersion) {
        continue;
      }
      const key = `${node.data.packageName}@${resolutionVersion}`;
      // local patches can have different location from than the root lock file
      // use the one from local package.json as the source of truth as long as the rest of the patch matches
      // this obviously doesn't cover the case of patch over a patch, but that's a super rare case and one can argue one can just join those two patches
      if (key.split('::locator')[0] !== keyExpr.split('::locator')[0]) {
        continue;
      } else {
        return [[key], { ...snapshot, resolution: key }];
      }
    }
    if (snapshot.version === node.data.version) {
      return [keys, snapshot];
    }
  }
}

const BERRY_LOCK_FILE_DISCLAIMER = `# This file is generated by running "yarn install" inside your project.\n# Manual changes might be lost - proceed with caution!\n\n`;

function generateRootWorkspacePackage(
  packageJson: NormalizedPackageJson
): YarnDependency & { resolution: string } {
  let isVersion4 = false;
  if (!!packageJson.packageManager) {
    const [_, version] = packageJson.packageManager.split('@');
    isVersion4 = !!version && satisfies(version, '>=4.0.0');
  }

  const reducer = (
    acc: Record<string, string>,
    [name, version]: [string, string]
  ) => {
    acc[name] = isVersion4 ? `npm:${version}` : version;
    return acc;
  };

  return {
    version: '0.0.0-use.local',
    resolution: `${packageJson.name}@workspace:.`,
    ...(packageJson.dependencies && {
      dependencies: Object.entries(packageJson.dependencies).reduce(
        reducer,
        {}
      ),
    }),
    ...(packageJson.peerDependencies && {
      peerDependencies: Object.entries(packageJson.peerDependencies).reduce(
        reducer,
        {}
      ),
    }),
    ...(packageJson.devDependencies && {
      devDependencies: Object.entries(packageJson.devDependencies).reduce(
        reducer,
        {}
      ),
    }),
    ...(packageJson.optionalDependencies && {
      optionalDependencies: Object.entries(
        packageJson.optionalDependencies
      ).reduce(reducer, {}),
    }),
    languageName: 'unknown',
    linkType: 'soft',
  };
}
