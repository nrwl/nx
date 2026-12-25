import type {
  Lockfile,
  LockfileResolution,
  PackageSnapshot,
  PackageSnapshots,
  ProjectSnapshot,
  ResolvedDependencies,
} from '@pnpm/lockfile-types';
import {
  assertPnpmModulesManifest,
  extractEnvLockfileDocument,
  isV5Syntax,
  joinPnpmLockfileDocuments,
  parseAndNormalizePnpmLockfile,
  stringifyToPnpmYaml,
} from './utils/pnpm-normalizer';
import { NormalizedPackageJson } from './utils/package-json';
import { sortObjectByKeys } from '../../../utils/object-sort';
import {
  RawProjectGraphDependency,
  validateDependency,
} from '../../../project-graph/project-graph-builder';
import {
  DependencyType,
  ProjectGraph,
  ProjectGraphExternalNode,
} from '../../../config/project-graph';
import { hashArray } from '../../../hasher/file-hasher';
import { CreateDependenciesContext } from '../../../project-graph/plugins';
import { getCatalogManager } from '../../../utils/catalog';
import {
  containShippedLocalFilePaths,
  containShippedLocalLinkRefs,
  assertNoWorkspaceModulePathCollision,
  normalizePrunedPatchPath,
  PNPM_LOCKFILE_RESOLUTION_CONFIG_FIELDS,
  type PnpmLockfileConfigField,
  relocatePrunedLocalPathSpec,
  resolveWorkspaceModuleDependency,
  uncontainLocalPath,
} from './pruned-output';
import {
  findLocalPathNode,
  findNodeMatchingVersion,
  getExternalNodes,
  isLocalPathSpecifier,
} from './project-graph-pruning';
import { isAbsolute, join, posix, relative, sep } from 'path';
import { workspaceRoot } from '../../../utils/workspace-root';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { logger } from '../../../utils/logger';
import { getWorkspacePackagesFromGraph } from '../utils/get-workspace-packages-from-graph';
import { satisfies, validRange } from 'semver';

// The dep types walked when pulling a copied module's own workspace deps into
// the pruned lockfile: production sections only, since a dependency's
// devDependencies are never installed. The root importer is different: it
// mirrors every manifest section, devDependencies included (see mapRootSnapshot).
const WORKSPACE_DEP_TYPES = ['dependencies', 'optionalDependencies'] as const;

let currentLockFileHash: string;

let parsedLockFile: Lockfile;

function parsePnpmLockFile(
  lockFileContent: string,
  lockFileHash: string
): Lockfile {
  if (lockFileHash === currentLockFileHash) {
    return parsedLockFile;
  }

  const results = parseAndNormalizePnpmLockfile(lockFileContent);
  parsedLockFile = results;
  currentLockFileHash = lockFileHash;
  return results;
}

export function getPnpmLockfileNodes(
  lockFileContent: string,
  lockFileHash: string
): {
  nodes: Record<string, ProjectGraphExternalNode>;
  keyMap: Map<string, Set<ProjectGraphExternalNode>>;
  /** Workspace-relative local path sources per node name. */
  localPathSources: Record<string, string[]>;
  /** The `file:` node each importer installs, per importer path and name. */
  installedLocalPathNodes: Record<string, Record<string, string>>;
} {
  const data = parsePnpmLockFile(lockFileContent, lockFileHash);
  if (+data.lockfileVersion.toString() >= 10) {
    console.warn(
      'Nx was tested only with pnpm lockfile version 5-9. If you encounter any issues, please report them and downgrade to older version of pnpm.'
    );
  }
  const isV5 = isV5Syntax(data);
  return getNodes(data, isV5);
}

export function getPnpmLockfileDependencies(
  lockFileContent: string,
  lockFileHash: string,
  ctx: CreateDependenciesContext,
  keyMap: Map<string, Set<ProjectGraphExternalNode>>
) {
  const data = parsePnpmLockFile(lockFileContent, lockFileHash);
  if (+data.lockfileVersion.toString() >= 10) {
    console.warn(
      'Nx was tested only with pnpm lockfile version 5-9. If you encounter any issues, please report them and downgrade to older version of pnpm.'
    );
  }
  const isV5 = isV5Syntax(data);
  return getDependencies(data, keyMap, isV5, ctx);
}

function invertRecordWithoutAliases(
  record: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [depName, depVersion] of Object.entries(record)) {
    if (isAliasVersion(depVersion)) {
      // Ignore alias specifiers so aliases do not replace actual package names
      continue;
    }
    result[depVersion] = depName;
  }
  return result;
}

const cachedInvertedRecords = new Map<string, Record<string, string>>();
function matchPropValue(
  record: Record<string, string> | undefined,
  key: string,
  originalPackageName: string,
  recordName: string
): string | undefined {
  if (!record) {
    return undefined;
  }
  let invertedRecord = cachedInvertedRecords.get(recordName);
  if (!invertedRecord) {
    // Inversion is only for non-alias specs to avoid alias -> target mislabeling.
    invertedRecord = invertRecordWithoutAliases(record);
    cachedInvertedRecords.set(recordName, invertedRecord);
  }
  const packageName = invertedRecord[key];
  if (packageName) {
    return packageName;
  }
  // check if non-aliased name is found
  if (
    record[originalPackageName] &&
    key.startsWith(`/${originalPackageName}/${record[originalPackageName]}`)
  ) {
    return originalPackageName;
  }
}

function matchedDependencyName(
  importer: Partial<PackageSnapshot>,
  key: string,
  originalPackageName: string
): string | undefined {
  return (
    matchPropValue(
      importer.dependencies,
      key,
      originalPackageName,
      'dependencies'
    ) ||
    matchPropValue(
      importer.optionalDependencies,
      key,
      originalPackageName,
      'optionalDependencies'
    ) ||
    matchPropValue(
      importer.peerDependencies,
      key,
      originalPackageName,
      'peerDependencies'
    )
  );
}

function getResolutionIntegrity(
  resolution: LockfileResolution | undefined
): string | undefined {
  return resolution && 'integrity' in resolution
    ? resolution.integrity
    : undefined;
}

function getResolutionTarball(
  resolution: LockfileResolution | undefined
): string | undefined {
  return resolution && 'tarball' in resolution ? resolution.tarball : undefined;
}

function createHashFromSnapshot(snapshot: PackageSnapshot, patchHash?: string) {
  const tarball = getResolutionTarball(snapshot.resolution);
  const baseHash =
    getResolutionIntegrity(snapshot.resolution) ||
    (tarball ? hashArray([tarball]) : undefined);

  // If there's a patch hash, combine it with the base hash
  if (patchHash && baseHash) {
    return hashArray([baseHash, patchHash]);
  }

  return baseHash ?? patchHash;
}

function isAliasVersion(depVersion: string) {
  return depVersion.startsWith('/') || depVersion.includes('@');
}

/**
 * Finds the appropriate patch hash for a package based on its name and version.
 * Follows PNPM's priority order (https://pnpm.io/settings#patcheddependencies):
 * 1. Exact version match (e.g., "vitest@3.2.4") - highest priority
 * 2. Version range match (e.g., "vitest@^3.0.0")
 * 3. Name-only match (e.g., "vitest") - lowest priority
 */
function findPatchHash(
  patchEntriesByPackage: Map<
    string,
    Array<{ versionSpecifier: string | null; hash: string }>
  >,
  packageName: string,
  version: string
): string | undefined {
  const entries = patchEntriesByPackage.get(packageName);
  if (!entries) {
    return undefined; // No patches for this package
  }

  // Check for exact version match first (highest priority)
  const exactMatch = entries.find(
    (entry) => entry.versionSpecifier === version
  );
  if (exactMatch) {
    return exactMatch.hash;
  }

  // Check for version range matches
  for (const entry of entries) {
    // Skip name-only entries (will be handled at the end with lowest priority)
    if (entry.versionSpecifier === null) {
      continue;
    }
    if (validRange(entry.versionSpecifier)) {
      try {
        if (satisfies(version, entry.versionSpecifier)) {
          return entry.hash;
        }
      } catch {
        // Invalid semver range, skip
      }
    }
  }

  // Fall back to name-only match (lowest priority)
  const nameOnlyMatch = entries.find(
    (entry) => entry.versionSpecifier === null
  );
  return nameOnlyMatch?.hash;
}

// The workspace-relative target of a `link:` version, or undefined when it
// escapes the workspace. Segment-aware: `..` and `../x` escape, a directory
// literally named `..cache` does not. Absolute targets are resolved against
// the workspace root.
function getLinkTargetInWorkspace(
  importerPath: string,
  depVersion: string
): string | undefined {
  const rawTarget = depVersion.slice('link:'.length);
  if (posix.isAbsolute(rawTarget) || isAbsolute(rawTarget)) {
    const rel = relative(workspaceRoot, rawTarget);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
      ? undefined
      : posix.normalize(rel.split(sep).join('/'));
  }
  const combined = posix.normalize(
    posix.join(importerPath === '.' ? '' : importerPath, rawTarget)
  );
  return combined === '..' || combined.startsWith('../') ? undefined : combined;
}

function getNodes(
  data: Lockfile,
  isV5: boolean
): {
  nodes: Record<string, ProjectGraphExternalNode>;
  keyMap: Map<string, Set<ProjectGraphExternalNode>>;
  localPathSources: Record<string, string[]>;
  installedLocalPathNodes: Record<string, Record<string, string>>;
} {
  cachedInvertedRecords.clear();
  const keyMap = new Map<string, Set<ProjectGraphExternalNode>>();
  const nodes: Map<string, Map<string, ProjectGraphExternalNode>> = new Map();

  // Extract and pre-parse patch information from patchedDependencies section
  const patchEntriesByPackage = new Map<
    string,
    Array<{
      versionSpecifier: string | null; // null for name-only patches
      hash: string;
    }>
  >();
  if (data.patchedDependencies) {
    for (const specifier of Object.keys(data.patchedDependencies)) {
      const patchInfo = data.patchedDependencies[specifier];
      const patchHash =
        typeof patchInfo === 'string'
          ? patchInfo
          : patchInfo && typeof patchInfo === 'object' && 'hash' in patchInfo
            ? patchInfo.hash
            : undefined;
      if (patchHash) {
        const packageName = extractNameFromKey(specifier, false);
        const versionSpecifier = getVersion(specifier, packageName) || null;
        let patchEntries = patchEntriesByPackage.get(packageName);
        if (!patchEntries) {
          patchEntries = [];
          patchEntriesByPackage.set(packageName, patchEntries);
        }
        patchEntries.push({
          versionSpecifier,
          hash: patchHash,
        });
      }
    }
  }

  // <version, aliases>, since several aliases can resolve to one version
  const maybeAliasedPackageVersions = new Map<string, Set<string>>();
  const addMaybeAlias = (depVersion: string, depName: string) => {
    let aliases = maybeAliasedPackageVersions.get(depVersion);
    if (!aliases) {
      aliases = new Set();
      maybeAliasedPackageVersions.set(depVersion, aliases);
    }
    aliases.add(depName);
  };

  if (data.importers['.'].optionalDependencies) {
    for (const [depName, depVersion] of Object.entries(
      data.importers['.'].optionalDependencies
    )) {
      if (isAliasVersion(depVersion)) {
        addMaybeAlias(depVersion, depName);
      }
    }
  }
  if (data.importers['.'].devDependencies) {
    for (const [depName, depVersion] of Object.entries(
      data.importers['.'].devDependencies
    )) {
      if (isAliasVersion(depVersion)) {
        addMaybeAlias(depVersion, depName);
      }
    }
  }
  if (data.importers['.'].dependencies) {
    for (const [depName, depVersion] of Object.entries(
      data.importers['.'].dependencies
    )) {
      if (isAliasVersion(depVersion)) {
        addMaybeAlias(depVersion, depName);
      }
    }
  }

  const packageNames = new Set<{
    key: string;
    packageName: string;
    hash?: string;
    alias?: boolean;
  }>();
  // pnpm omits the packages block for workspace-only lockfiles (no external deps)
  for (const [key, snapshot] of Object.entries(data.packages ?? {})) {
    let packageNameObj;
    const originalPackageName = extractNameFromKey(key, isV5);
    if (!originalPackageName) {
      continue;
    }

    // Extract version from the key to match against patch specifiers
    const versionFromKey = getVersion(key, originalPackageName);
    // Parse the base version (without peer dependency info, etc.)
    const baseVersion = parseBaseVersion(versionFromKey, isV5);

    // Find the appropriate patch hash using PNPM's priority order:
    // 1. Exact version match, 2. Version range match, 3. Name-only match
    const patchHash = findPatchHash(
      patchEntriesByPackage,
      originalPackageName,
      baseVersion
    );
    const hash = createHashFromSnapshot(snapshot, patchHash);

    // snapshot already has a name
    if (snapshot.name) {
      packageNameObj = {
        key,
        packageName: snapshot.name,
        hash,
      };
    }
    const rootDependencyName =
      matchedDependencyName(data.importers['.'], key, originalPackageName) ||
      matchedDependencyName(
        data.importers['.'],
        `/${key}`,
        originalPackageName
      ) ||
      // only root importers have devDependencies
      matchPropValue(
        data.importers['.'].devDependencies,
        key,
        originalPackageName,
        'devDependencies'
      ) ||
      matchPropValue(
        data.importers['.'].devDependencies,
        `/${key}`,
        originalPackageName,
        'devDependencies'
      );
    if (rootDependencyName) {
      packageNameObj = {
        key,
        packageName: rootDependencyName,
        hash,
      };
    }

    if (!snapshot.name && !rootDependencyName) {
      packageNameObj = {
        key,
        packageName: originalPackageName,
        hash,
      };
    }

    if (snapshot.peerDependencies) {
      for (const [depName, depVersion] of Object.entries(
        snapshot.peerDependencies
      )) {
        if (isAliasVersion(depVersion)) {
          addMaybeAlias(depVersion, depName);
        }
      }
    }
    if (snapshot.optionalDependencies) {
      for (const [depName, depVersion] of Object.entries(
        snapshot.optionalDependencies
      )) {
        if (isAliasVersion(depVersion)) {
          addMaybeAlias(depVersion, depName);
        }
      }
    }
    if (snapshot.dependencies) {
      for (const [depName, depVersion] of Object.entries(
        snapshot.dependencies
      )) {
        if (isAliasVersion(depVersion)) {
          addMaybeAlias(depVersion, depName);
        }
      }
    }

    if (packageNameObj) {
      packageNames.add(packageNameObj);
    }
    for (const aliasedDep of maybeAliasedPackageVersions.get(`/${key}`) ?? []) {
      packageNames.add({
        key,
        packageName: aliasedDep,
        hash,
        alias: true,
      });
    }
    for (const localAlias of maybeAliasedPackageVersions.get(key) ?? []) {
      packageNames.add({
        key,
        packageName: localAlias,
        hash,
        alias: true,
      });
    }
  }

  for (const { key, packageName, hash, alias } of packageNames) {
    const rawVersion = findVersion(key, packageName, isV5, alias);
    if (!rawVersion) {
      continue;
    }
    const version = parseBaseVersion(rawVersion, isV5);
    if (!version) {
      continue;
    }

    let versionNodes = nodes.get(packageName);
    if (!versionNodes) {
      versionNodes = new Map();
      nodes.set(packageName, versionNodes);
    }

    let node = versionNodes.get(version);
    if (!node) {
      node = {
        type: 'npm',
        name:
          version && !version.startsWith('npm:')
            ? `npm:${packageName}@${version}`
            : `npm:${packageName}`,
        data: {
          version,
          packageName,
          hash: hash ?? hashArray([packageName, version]),
        },
      };
      versionNodes.set(version, node);
    }
    const keyNodes = keyMap.get(key);
    if (!keyNodes) {
      keyMap.set(key, new Set([node]));
    } else {
      keyNodes.add(node);
    }
  }

  assertPnpmModulesManifest();

  const results: Record<string, ProjectGraphExternalNode> = {};

  for (const [packageName, versionMap] of nodes.entries()) {
    let hoistedNode: ProjectGraphExternalNode | undefined;
    if (versionMap.size === 1) {
      hoistedNode = versionMap.values().next().value;
    } else {
      const hoistedVersion = getHoistedVersion(
        packageName,
        versionMap,
        data.importers['.'],
        isV5
      );
      hoistedNode = hoistedVersion ? versionMap.get(hoistedVersion) : undefined;
    }
    if (hoistedNode) {
      hoistedNode.name = `npm:${packageName}`;
    }

    versionMap.forEach((node) => {
      results[node.name] = node;
    });
  }

  // The sources of the packages installed from the local file tree, whose
  // contents the lockfile does not record.
  const localPathSources: Record<string, string[]> = {};
  const addLocalPathSource = (nodeName: string, source: string) => {
    const sources = (localPathSources[nodeName] ??= []);
    if (!sources.includes(source)) {
      sources.push(source);
      sources.sort();
    }
  };
  for (const [key, snapshot] of Object.entries(data.packages ?? {})) {
    const resolution = snapshot.resolution as
      | { directory?: string; tarball?: string }
      | undefined;
    const source =
      resolution?.directory ??
      (resolution?.tarball?.startsWith('file:')
        ? resolution.tarball.slice('file:'.length)
        : undefined);
    if (typeof source !== 'string') {
      continue;
    }
    for (const node of keyMap.get(key) ?? []) {
      addLocalPathSource(node.name, posix.normalize(source));
    }
  }

  // `link:` dependencies have no packages entry, so an `externalDependencies`
  // input naming one fails hashing with "could not be found". Mint one node per
  // name under the bare `npm:<name>`, hashed on the link path, visiting
  // importers root-first, then lexicographically. The input names a package,
  // not a target, so one node per name loses nothing. Each importer loads its
  // own link, so the node's sources cover every target inside the workspace.
  // Links to importers are workspace projects and are skipped.
  const importerPaths = Object.keys(data.importers ?? {}).sort((a, b) =>
    a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)
  );
  const importerPathSet = new Set(importerPaths);
  for (const importerPath of importerPaths) {
    const importer = data.importers[importerPath];
    for (const depType of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ] as const) {
      const deps = importer[depType] as Record<string, string> | undefined;
      if (!deps) {
        continue;
      }
      for (const [depName, depVersion] of Object.entries(deps)) {
        if (typeof depVersion !== 'string' || !depVersion.startsWith('link:')) {
          continue;
        }
        const target = getLinkTargetInWorkspace(importerPath, depVersion);
        if (target !== undefined && importerPathSet.has(target)) {
          continue;
        }
        const bareName = `npm:${depName}`;
        if (!results[bareName]) {
          results[bareName] = {
            type: 'npm',
            name: bareName,
            data: {
              version: depVersion,
              packageName: depName,
              hash: hashArray([depName, depVersion]),
            },
          };
        } else if (!results[bareName].data.version.startsWith('link:')) {
          continue; // a hoisted registry version wins
        }
        if (target !== undefined) {
          addLocalPathSource(bareName, target);
        }
      }
    }
  }

  // An override can install a registry copy for a `file:` spec, so the
  // version each importer records decides
  const installedLocalPathNodes: Record<
    string,
    Record<string, string>
  > = Object.create(null);
  for (const importerPath of importerPaths) {
    const importer = data.importers[importerPath];
    for (const depType of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ] as const) {
      const deps = importer[depType] as Record<string, string> | undefined;
      for (const [depName, depVersion] of Object.entries(deps ?? {})) {
        if (typeof depVersion !== 'string' || !depVersion.startsWith('file:')) {
          continue;
        }
        for (const node of keyMap.get(`${depName}@${depVersion}`) ?? []) {
          if (node.data.packageName === depName) {
            (installedLocalPathNodes[importerPath] ??= Object.create(null))[
              depName
            ] = node.name;
            break;
          }
        }
      }
    }
  }

  return { nodes: results, keyMap, localPathSources, installedLocalPathNodes };
}

// The version that gets the bare `npm:<name>` node when a package has several
// versions: the one the root importer declares, read from the lockfile. Other
// packages get no bare node, so an `externalDependencies` input hashes every
// version. The versions that node_modules and `.modules.yaml` hoist depend on
// the install history and the platform, and the node names decide task hashes
// and pruned lockfiles.
function getHoistedVersion(
  packageName: string,
  versionMap: Map<string, ProjectGraphExternalNode>,
  rootImporter: ProjectSnapshot | undefined,
  isV5: boolean
): string | undefined {
  for (const depType of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
  ] as const) {
    const rawVersion = rootImporter?.[depType]?.[packageName];
    const version =
      typeof rawVersion === 'string'
        ? parseBaseVersion(rawVersion, isV5)
        : undefined;
    if (version && versionMap.has(version)) {
      return version;
    }
  }
  return undefined;
}

function getDependencies(
  data: Lockfile,
  keyMap: Map<string, Set<ProjectGraphExternalNode>>,
  isV5: boolean,
  ctx: CreateDependenciesContext
): RawProjectGraphDependency[] {
  const results: RawProjectGraphDependency[] = [];
  // pnpm omits the packages block for workspace-only lockfiles (no external deps)
  Object.entries(data.packages ?? {}).forEach(([key, snapshot]) => {
    const nodes = keyMap.get(key);
    if (!nodes) {
      throw new Error(`Could not find external nodes for "${key}".`);
    }
    nodes.forEach((node) => {
      [snapshot.dependencies, snapshot.optionalDependencies].forEach(
        (section) => {
          if (section) {
            Object.keys(section).forEach((name) => {
              const versionRange = section[name];
              const version = parseBaseVersion(
                findVersion(versionRange, name, isV5),
                isV5
              );
              const target =
                keyMap.get(versionRange)?.values().next().value ||
                getExternalNodes(ctx)[`npm:${name}@${version}`] ||
                getExternalNodes(ctx)[`npm:${name}`];
              if (target) {
                const dep: RawProjectGraphDependency = {
                  source: node.name,
                  target: target.name,
                  type: DependencyType.static,
                };
                validateDependency(dep, ctx);
                results.push(dep);
              }
            });
          }
        }
      );
    });
  });

  return results;
}

function parseBaseVersion(rawVersion: string, isV5: boolean): string {
  return isV5 ? rawVersion.split('_')[0] : rawVersion.split('(')[0];
}

export function stringifyPnpmLockfile(
  graph: ProjectGraph,
  rootLockFileContent: string,
  packageJson: NormalizedPackageJson,
  workspaceRoot: string,
  projectRoot?: string
): string {
  const data = parseAndNormalizePnpmLockfile(rootLockFileContent);
  const { lockfileVersion, importers } = data;
  // pnpm omits the packages block for workspace-only lockfiles (no external deps)
  const packages = data.packages ?? {};

  const packageIndex = indexPackagesByName(packages, +lockfileVersion);

  const workspaceModules = getWorkspacePackagesFromGraph(graph);
  const isImporterWorkspaceModule = (
    importerPath: string,
    importer: ProjectSnapshot,
    depName: string
  ) =>
    !!resolveWorkspaceModuleDependency(
      workspaceModules,
      depName,
      importer.specifiers?.[depName] ?? '',
      importerPath,
      workspaceRoot
    );

  // A peer another workspace module declares is not recorded under the
  // depending importer when pnpm's `autoInstallPeers` is off, so the lockfile
  // importer alone cannot surface it. copy-workspace-modules still moves such a
  // peer into the copied module's `dependencies` (pnpm rejects a `file:`/`link:`
  // spec under peerDependencies), so read the module manifest to find
  // workspace-module siblings and non-workspace local-path peers and keep the
  // pruned lockfile in sync; a missing edge installs cleanly but the module
  // fails at require time with MODULE_NOT_FOUND. Cached per module root.
  type ManifestPeers = {
    workspaceSiblings: string[];
    localPathPeers: Array<[name: string, spec: string]>;
    registryPeers: Array<[name: string, spec: string]>;
  };
  const manifestPeersCache = new Map<string, ManifestPeers>();
  const getManifestPeers = (importerPath: string): ManifestPeers => {
    let peers = manifestPeersCache.get(importerPath);
    if (peers) {
      return peers;
    }
    peers = { workspaceSiblings: [], localPathPeers: [], registryPeers: [] };
    const manifestPath = join(workspaceRoot, importerPath, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        for (const [name, spec] of Object.entries(
          manifest.peerDependencies ?? {}
        )) {
          if (
            resolveWorkspaceModuleDependency(
              workspaceModules,
              name,
              String(spec),
              importerPath,
              workspaceRoot
            )
          ) {
            peers.workspaceSiblings.push(name);
          } else if (typeof spec === 'string' && isLocalPathSpecifier(spec)) {
            peers.localPathPeers.push([name, spec]);
          } else if (typeof spec === 'string') {
            peers.registryPeers.push([name, spec]);
          }
        }
      } catch {
        // Fall back to the lockfile importer only.
        logger.warn(
          `Could not read ${manifestPath} while pruning the pnpm lockfile; a peer dependency it declares may be missing from the pruned lockfile.`
        );
      }
    }
    manifestPeersCache.set(importerPath, peers);
    return peers;
  };

  const { snapshot: rootSnapshot, importers: requiredImporters } =
    mapRootSnapshot(
      packageJson,
      importers,
      packages,
      packageIndex,
      graph,
      workspaceModules,
      +lockfileVersion,
      workspaceRoot,
      projectRoot
    );
  const snapshots = mapSnapshots(
    packages,
    packageIndex,
    getExternalNodes(graph),
    +lockfileVersion
  );

  // Walk transitive workspace deps so every module copy-workspace-modules
  // writes to disk gets a matching directory-package entry. Without this, pnpm
  // errors with ERR_PNPM_OUTDATED_LOCKFILE on transitive workspace chains.
  const allRequiredImporters: Record<string, string> = { ...requiredImporters };
  const queue = Object.keys(requiredImporters);
  const enqueueWorkspaceModule = (depName: string) => {
    if (!(depName in allRequiredImporters)) {
      allRequiredImporters[depName] = workspaceModules.get(depName)!.data.root;
      queue.push(depName);
    }
  };
  while (queue.length > 0) {
    const pkgName = queue.shift()!;
    const importerPath = allRequiredImporters[pkgName];
    const importer = importers[importerPath];
    if (importer) {
      for (const depType of WORKSPACE_DEP_TYPES) {
        const deps = importer[depType];
        if (!deps) continue;
        for (const depName of Object.keys(deps)) {
          if (isImporterWorkspaceModule(importerPath, importer, depName)) {
            enqueueWorkspaceModule(depName);
          }
        }
      }
    }
    // Peers pnpm did not auto-install are absent from the importer above; pull
    // them from the manifest so their directory package is emitted too.
    for (const depName of getManifestPeers(importerPath).workspaceSiblings) {
      enqueueWorkspaceModule(depName);
    }
  }

  // Emit each copied workspace module as a pnpm `file:` directory dependency,
  // the shape `pnpm install` produces natively for a file: dependency. A module
  // becomes a package keyed `<name>@file:workspace_modules/<name>` with a
  // directory resolution and its resolved production closure; inter-module edges
  // become `file:` refs. This is what a standalone production install expects:
  // the modules resolve as file: directory packages, not workspace packages, so
  // no `packages:` workspace file and no importer blocks for them.
  const workspaceModulePackages: PackageSnapshots = {};
  // `<name>@file:<relocated-path>` keys for backfilled file: peers, mapped to
  // the relocated target path; entries are synthesized after the loop.
  const localPathPeerEntries = new Map<string, string>();
  // Output paths for the copied workspace modules, so the relocation pass can
  // recognize them by identity. A workspace directory named `workspace_modules`
  // is a real source that must relocate, and only the assembly knows which of
  // the two a path is.
  const synthesizedModulePaths = new Set<string>();
  // Snapshots whose manifest-declared peers are backfilled after the relocation
  // pass, so the refs that pass writes are not relocated a second time.
  const pendingPeerBackfills: {
    snapshot: PackageSnapshot;
    importerPath: string;
  }[] = [];
  // `<name>@file:workspace_modules/<name>` keys of the copied modules whose
  // manifest declares a registry peer, mapped to that peer's declared range and
  // the version pnpm resolved it to. pnpm qualifies such a `file:` directory
  // dependency with the resolved version while recording the declared range on
  // the entry, so both are needed; the suffix is applied once the whole
  // lockfile is assembled, so every ref can be rewritten in one place.
  const modulePeers = new Map<
    string,
    {
      declarations: Record<string, string>;
      resolved: Record<string, string>;
    }
  >();
  for (const [packageName, importerPath] of Object.entries(
    allRequiredImporters
  )) {
    const baseImporter = importers[importerPath];
    if (!baseImporter) continue;

    const snapshot: PackageSnapshot = {
      resolution: {
        directory: `workspace_modules/${packageName}`,
        type: 'directory',
      },
    } as PackageSnapshot;
    for (const depType of WORKSPACE_DEP_TYPES) {
      const deps = baseImporter[depType];
      if (!deps) continue;
      const resolved: Record<string, string> = {};
      for (const [depName, ref] of Object.entries(deps)) {
        // Sibling workspace modules resolve to their own directory package; npm
        // deps (resolved peers included) keep the ref from the source importer.
        if (isImporterWorkspaceModule(importerPath, baseImporter, depName)) {
          resolved[depName] = `file:workspace_modules/${depName}`;
        } else if (ref.startsWith('link:')) {
          // pnpm reads a snapshot link: ref relative to the lockfile dir, so
          // rebase the importer-relative ref onto the deploy root, relocated to
          // its shipped location (file: refs are lockfile-dir-relative and get
          // contained by containShippedLocalFilePaths below; an unshippable
          // target keeps its ref, matching the copied manifest).
          const relocation = relocatePrunedLocalPathSpec(ref, importerPath, '');
          resolved[depName] = relocation?.spec ?? ref;
        } else {
          resolved[depName] = ref;
        }
      }
      snapshot[depType] = resolved;
    }

    pendingPeerBackfills.push({ snapshot, importerPath });

    const declarations: Record<string, string> = {};
    const resolved: Record<string, string> = {};
    for (const [peerName, peerSpec] of getManifestPeers(importerPath)
      .registryPeers) {
      const resolvedPeer =
        snapshot.dependencies?.[peerName] ??
        snapshot.optionalDependencies?.[peerName] ??
        baseImporter.dependencies?.[peerName] ??
        baseImporter.optionalDependencies?.[peerName];
      if (typeof resolvedPeer === 'string') {
        declarations[peerName] = peerSpec;
        resolved[peerName] = resolvedPeer;
      }
    }
    if (Object.keys(resolved).length > 0) {
      modulePeers.set(`${packageName}@file:workspace_modules/${packageName}`, {
        declarations,
        resolved,
      });
    }

    synthesizedModulePaths.add(`workspace_modules/${packageName}`);
    workspaceModulePackages[
      `${packageName}@file:workspace_modules/${packageName}`
    ] = snapshot;
  }

  // Relocate the source snapshots' link: refs before the merge below, while the
  // assembly's own already-relocated entries are still separate from them.
  containShippedLocalLinkRefs(snapshots);

  const output: Lockfile & { packages: PackageSnapshots } = {
    ...data,
    lockfileVersion,
    importers: {
      '.': rootSnapshot,
    },
    packages: { ...snapshots, ...workspaceModulePackages },
  };

  // Relocate vendored file: refs (keys, resolutions, snapshot/importer refs) to
  // their shipped location under LOCAL_PATH_MODULES_DIR; link: refs and the
  // manifest are already relocated upstream. Everything assembled below is
  // relocated at its synthesis site, which is why it is added afterwards: a
  // second pass over an already-relocated path cannot tell it apart from a
  // workspace path that genuinely starts with the shipped directory's name.
  assertNoWorkspaceModulePathCollision(snapshots, synthesizedModulePaths);
  containShippedLocalFilePaths(output, synthesizedModulePaths);

  // Peers pnpm left out of the importer (autoInstallPeers off) still ship as
  // real dependencies, matching the copied manifest that moves every
  // peer-declared workspace module or local path into dependencies. A
  // local-path peer gets the snapshot edge pnpm records when it auto-installs
  // the peer, relocated to its shipped location; an unshippable target keeps
  // its spec, matching the copied manifest (copy-workspace-modules already
  // warned).
  for (const { snapshot, importerPath } of pendingPeerBackfills) {
    const { workspaceSiblings, localPathPeers } =
      getManifestPeers(importerPath);
    if (workspaceSiblings.length === 0 && localPathPeers.length === 0) {
      continue;
    }
    snapshot.dependencies ??= {};
    for (const depName of workspaceSiblings) {
      snapshot.dependencies[depName] ??= `file:workspace_modules/${depName}`;
    }
    for (const [depName, spec] of localPathPeers) {
      if (snapshot.dependencies[depName]) {
        continue;
      }
      const relocation = relocatePrunedLocalPathSpec(spec, importerPath, '');
      const ref = relocation?.spec ?? spec;
      snapshot.dependencies[depName] = ref;
      if (ref.startsWith('file:') && !relocation?.reason) {
        localPathPeerEntries.set(
          `${depName}@${ref}`,
          ref.slice('file:'.length)
        );
      }
    }
  }

  // A backfilled file: peer has no package entry to carry (pnpm never resolved
  // it), so synthesize the entry pnpm itself writes when it auto-installs the
  // peer: a directory resolution for a directory target, a tarball resolution
  // for a packed file (integrity is optional for a local tarball). link: refs
  // need no entry. Entries the prune already carries win, compared against the
  // relocated keys since both sides are relocated by this point.
  for (const [key, shippedPath] of localPathPeerEntries) {
    if (key in output.packages) {
      continue;
    }
    let isFile = false;
    try {
      // Read the source from its original workspace location; the ref, and so
      // the entry the output ships, names the relocated location.
      isFile = statSync(
        join(workspaceRoot, uncontainLocalPath(shippedPath))
      ).isFile();
    } catch {
      // Missing target: emit the directory shape; the install surfaces the
      // missing path either way.
    }
    output.packages[key] = {
      resolution: isFile
        ? { tarball: `file:${shippedPath}` }
        : { directory: shippedPath, type: 'directory' },
    } as PackageSnapshot;
  }
  output.packages = sortObjectByKeys(output.packages);

  applyWorkspaceModulePeerSuffixes(output, modulePeers);

  stripStandaloneLockfileConfig(output);

  return joinPnpmLockfileDocuments(
    extractEnvLockfileDocument(rootLockFileContent),
    stringifyToPnpmYaml(output)
  );
}

/**
 * Qualifies each copied workspace module that declares a registry peer the way
 * pnpm records a `file:` directory dependency with a resolved peer: the package
 * key and its snapshot key take a `(peer@version)` suffix built from the
 * resolved versions, the package entry carries the peers' declared ranges, and
 * every ref pointing at the key takes the same suffix. Without them pnpm 12.21+
 * reads the entry as outdated and refuses a `--frozen-lockfile` install
 * (ERR_PNPM_OUTDATED_LOCKFILE). Lockfiles whose modules declare no registry peer
 * are untouched.
 */
function applyWorkspaceModulePeerSuffixes(
  lockfile: Lockfile,
  modulePeers: Map<
    string,
    {
      declarations: Record<string, string>;
      resolved: Record<string, string>;
    }
  >
): void {
  if (modulePeers.size === 0) {
    return;
  }
  const suffixByKey = new Map<string, string>();
  for (const [key, { resolved }] of modulePeers) {
    const names = Object.keys(resolved).sort();
    suffixByKey.set(
      key,
      `(${names.map((name) => `${name}@${resolved[name]}`).join(')(')})`
    );
  }
  const withSuffix = (ref: unknown): unknown => {
    if (typeof ref !== 'string') {
      return ref;
    }
    const suffix = suffixByKey.get(ref);
    if (suffix !== undefined) {
      return `${ref}${suffix}`;
    }
    // A ref names the dependency by its `file:` specifier, while the key that
    // carries the peer suffix is `<name>@file:...`. Match on the specifier so
    // both spellings get the same suffix.
    const suffixBySpecifier = [...suffixByKey].find(([key]) =>
      key.endsWith(`@${ref}`)
    );
    return suffixBySpecifier === undefined
      ? ref
      : `${ref}${suffixBySpecifier[1]}`;
  };

  // The entry key carries the suffix here; the writer splits it back out into a
  // suffixed snapshot key and a bare package key. Each block is rebuilt rather
  // than mutated in place, so a key is moved exactly once.
  if (lockfile.packages) {
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(lockfile.packages)) {
      const suffix = suffixByKey.get(key);
      if (suffix === undefined) {
        next[key] = entry;
        continue;
      }
      (entry as PackageSnapshot).peerDependencies = {
        ...modulePeers.get(key)?.declarations,
        ...(entry as PackageSnapshot).peerDependencies,
      };
      next[`${key}${suffix}`] = entry;
    }
    lockfile.packages = sortObjectByKeys(next) as typeof lockfile.packages;
  }

  // Every ref that points at one of the renamed keys. Importers carry the
  // `file:` ref both as a plain string and as a `{ specifier, version }` pair.
  const visitRefs = (deps: Record<string, unknown> | undefined) => {
    if (!deps) {
      return;
    }
    for (const [name, ref] of Object.entries(deps)) {
      if (ref && typeof ref === 'object' && 'version' in ref) {
        const version = (ref as { version?: unknown }).version;
        const qualified = withSuffix(version);
        if (qualified !== version) {
          (ref as { version?: unknown }).version = qualified;
        }
      } else {
        const qualified = withSuffix(ref);
        if (qualified !== ref) {
          deps[name] = qualified;
        }
      }
    }
  };
  for (const importer of Object.values(lockfile.importers ?? {})) {
    for (const section of WORKSPACE_DEP_TYPES) {
      visitRefs(importer[section] as Record<string, unknown> | undefined);
    }
  }
  for (const entry of Object.values(lockfile.packages ?? {})) {
    for (const section of WORKSPACE_DEP_TYPES) {
      visitRefs(
        (entry as unknown as Record<string, unknown>)[section] as
          | Record<string, unknown>
          | undefined
      );
    }
  }
}

/**
 * Removes settings a standalone, pruned lockfile cannot satisfy on its own.
 *
 * A pruned build output ships `package.json`, the lockfile, and the copied
 * `workspace_modules/` directories. It carries no resolution-time pnpm config:
 * any `pnpm-workspace.yaml` it emits holds only install-time settings
 * (build-script approvals, `supportedArchitectures`), never `overrides`,
 * `packageExtensions`, or catalogs. pnpm 11 also no longer reads the `pnpm` field
 * from `package.json`, so the lockfile's stored config (`overrides`, `settings`,
 * `catalogs`, ...) has no backing source in the output. pnpm validates these
 * against that (now absent) config and aborts `pnpm install --frozen-lockfile`
 * with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH. Their effect is already baked into the
 * resolved snapshots, so removing them keeps the install identical.
 *
 * The fields come from `PNPM_RESOLUTION_CONFIG` in `pruned-output`, which pairs
 * each one with the `pnpm.*` manifest key `stripPrunedLockfilePnpmConfig` drops
 * from the emitted `package.json`, so the two strips cannot drift.
 *
 * `patchedDependencies` is kept, but scoped to the patches whose package
 * survives the prune: an entry for a dropped package has no snapshot to attach
 * to and aborts the install with a config mismatch. The `.patch` files and the
 * matching config are carried into the pruned output separately (see
 * `getPrunedPnpmPatchArtifacts` in pruned-output).
 */
function stripStandaloneLockfileConfig(lockfile: Lockfile): void {
  // `catalogs` is absent from the Lockfile type but present in pnpm 10+ files.
  const config = lockfile as Partial<Record<PnpmLockfileConfigField, unknown>>;
  for (const field of PNPM_LOCKFILE_RESOLUTION_CONFIG_FIELDS) {
    delete config[field];
  }
  filterPatchedDependenciesToPrunedPackages(lockfile);
}

/**
 * Drops `patchedDependencies` entries whose package is no longer in the pruned
 * lockfile. pnpm matches each entry against an installed package, so a dangling
 * entry aborts `pnpm install --frozen-lockfile` with a config mismatch.
 *
 * A patch key is `name`, `name@version`, or `name@range` (pnpm records the key
 * verbatim, so a range key stays a range). Package keys are always versioned
 * (`name@version`, with an optional `(peer@ver)`/`(patch_hash=...)` suffix), so
 * matching mirrors `findPatchHash`: a name-only key matches any surviving
 * version, otherwise the resolved version must equal the key's version or
 * satisfy its range.
 */
function filterPatchedDependenciesToPrunedPackages(lockfile: Lockfile): void {
  if (!lockfile.patchedDependencies) {
    return;
  }
  const packageKeys = Object.keys(lockfile.packages ?? {});
  for (const patchKey of Object.keys(lockfile.patchedDependencies)) {
    if (!patchKeyMatchesPrunedPackage(patchKey, packageKeys)) {
      delete lockfile.patchedDependencies[patchKey];
      continue;
    }
    // pnpm 9-10 record the patch path in the lockfile (object form), and pnpm
    // --frozen-lockfile aborts with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH when it
    // disagrees with the emitted config. Rewrite it to the same `patches/<...>`
    // path the pruned output ships via the shared `normalizePrunedPatchPath`, so
    // the lockfile and the config stay identical. pnpm 11 records a bare hash, so
    // there is no path.
    const entry = lockfile.patchedDependencies[patchKey] as unknown;
    if (entry && typeof entry === 'object' && 'path' in entry) {
      const patch = entry as { path: string };
      patch.path = normalizePrunedPatchPath(patch.path);
    }
  }
  if (Object.keys(lockfile.patchedDependencies).length === 0) {
    delete lockfile.patchedDependencies;
  }
}

/**
 * Whether a `patchedDependencies` key still targets a package that survived the
 * prune. Decomposes both the key and each package key into name + version and
 * applies the same exact/range/name-only rules as `findPatchHash`.
 */
function patchKeyMatchesPrunedPackage(
  patchKey: string,
  packageKeys: string[]
): boolean {
  const patchName = extractNameFromKey(patchKey, false);
  const versionSpec =
    patchName === patchKey ? null : getVersion(patchKey, patchName);
  return packageKeys.some((key) => {
    if (extractNameFromKey(key, false) !== patchName) {
      return false;
    }
    // Strip any `(peer@ver)`/`(patch_hash=...)` suffix to get the resolved version.
    const version = getVersion(key, patchName).split('(')[0];
    // A `file:` directory package is a copied workspace module, never the target
    // of a patchedDependencies entry (which patches a versioned npm package); a
    // name-only patch key must not latch onto a same-named workspace module.
    if (version.startsWith('file:')) {
      return false;
    }
    if (versionSpec === null) {
      return true;
    }
    if (version === versionSpec) {
      return true;
    }
    try {
      return (
        validRange(versionSpec) !== null && satisfies(version, versionSpec)
      );
    } catch {
      return false;
    }
  });
}

function mapSnapshots(
  packages: PackageSnapshots,
  packageIndex: PackageIndex,
  nodes: Record<string, ProjectGraphExternalNode>,
  lockfileVersion: number
): PackageSnapshots {
  const result: PackageSnapshots = {};
  Object.values(nodes).forEach((node) => {
    const matchedKeys = findOriginalKeys(
      packages,
      packageIndex,
      node,
      lockfileVersion,
      { returnFullKey: true }
    );

    // the package manager doesn't check for types of dependencies
    // so we can safely set all to prod
    matchedKeys.forEach(([key, snapshot]: [string, LegacyPackageSnapshot]) => {
      if (lockfileVersion >= 9) {
        delete snapshot.dev;
        result[key] = snapshot;
      } else {
        snapshot.dev = false; // all dependencies are prod
        remapDependencies(snapshot);
        if (getResolutionTarball(snapshot.resolution)) {
          // tarballs are not prefixed with /
          result[key] = snapshot;
        } else {
          result[`/${key}`] = snapshot;
        }
      }
    });
  });
  return result;
}

function remapDependencies(snapshot: LegacyPackageSnapshot) {
  (
    [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
      'peerDependencies',
    ] as const
  ).forEach((depType) => {
    const deps = snapshot[depType];
    if (deps) {
      for (const [packageName, version] of Object.entries(deps)) {
        if (version.match(/^[a-zA-Z]+.*/)) {
          // remap packageName@version to packageName/version
          deps[packageName] = `/${version.replace(/([a-zA-Z].+)@/, '$1/')}`;
        }
      }
    }
  });
}

type PackageIndex = Map<string, Array<[string, PackageSnapshot]>>;

// pre-v9 lockfiles also record `dev` and `devDependencies` on package snapshots
type LegacyPackageSnapshot = PackageSnapshot & {
  dev?: boolean;
  devDependencies?: Record<string, string>;
};

// Bucket package keys by their package name so a node only scans its own name's
// versions instead of every key (was O(nodes * allPackages)). v5 is excluded
// below and keeps the full scan: its standard keys use a "/" separator while
// tarball keys use "@", so a single name index would misfile v5 tarballs.
function indexPackagesByName(
  packages: PackageSnapshots,
  lockfileVersion: number
): PackageIndex {
  const isV5 = lockfileVersion < 6;
  const index: PackageIndex = new Map();
  for (const key of Object.keys(packages)) {
    const name = extractNameFromKey(key, isV5);
    let bucket = index.get(name);
    if (!bucket) index.set(name, (bucket = []));
    bucket.push([key, packages[key]]);
  }
  return index;
}

// npm alias version is "npm:<name>@<ver>"; extract <name> the same way
// versionIsAlias does so the index lookup matches the alias branch below.
function aliasTargetName(version: string): string {
  return version.slice('npm:'.length, version.indexOf('@', 'npm:'.length + 1));
}

const NO_CANDIDATES: Array<[string, PackageSnapshot]> = [];

function findOriginalKeys(
  packages: PackageSnapshots,
  packageIndex: PackageIndex,
  node: ProjectGraphExternalNode,
  lockfileVersion: number,
  { returnFullKey }: { returnFullKey?: boolean } = {}
): Array<[string, PackageSnapshot]> {
  const {
    data: { packageName, version },
  } = node;
  const candidates: Iterable<[string, PackageSnapshot]> =
    lockfileVersion >= 6
      ? (packageIndex.get(
          version.startsWith('npm:') ? aliasTargetName(version) : packageName
        ) ?? NO_CANDIDATES)
      : Object.entries(packages);
  const matchedKeys: Array<[string, PackageSnapshot]> = [];
  for (const [key, snapshot] of candidates) {
    // tarball package (legacy lockfile formats key these differently; on v9+ the
    // version-keyed branch below returns the correct full `name@<spec>` key, so
    // restricting this to <9 avoids emitting a duplicate, name-stripped key for
    // file:/https: tarball packages).
    if (
      lockfileVersion < 9 &&
      key.startsWith(`${packageName}@${version}`) &&
      getResolutionTarball(snapshot.resolution)
    ) {
      matchedKeys.push([getVersion(key, packageName), snapshot]);
    }
    // standard package
    if (lockfileVersion < 6 && key.startsWith(`${packageName}/${version}`)) {
      matchedKeys.push([
        returnFullKey ? key : getVersion(key, packageName),
        snapshot,
      ]);
    }
    if (
      lockfileVersion >= 6 &&
      lockfileVersion < 9 &&
      key.startsWith(`${packageName}@${version}`)
    ) {
      matchedKeys.push([
        // we need to replace the @ with / for v5-7 syntax because the dpParse function expects old format
        returnFullKey
          ? key.replace(
              `${packageName}@${version}`,
              `${packageName}/${version}`
            )
          : getVersion(key, packageName),
        snapshot,
      ]);
    }
    if (lockfileVersion >= 9 && key.startsWith(`${packageName}@${version}`)) {
      matchedKeys.push([
        returnFullKey ? key : getVersion(key, packageName),
        snapshot,
      ]);
    }
    // alias package
    if (versionIsAlias(key, version, lockfileVersion)) {
      if (lockfileVersion >= 9) {
        // no postprocessing needed for v9
        matchedKeys.push([key, snapshot]);
      } else {
        // for root specifiers we need to ensure alias is prefixed with /
        const prefixedKey = returnFullKey ? key : `/${key}`;
        const mappedKey = prefixedKey.replace(/(\/?..+)@/, '$1/');
        matchedKeys.push([mappedKey, snapshot]);
      }
    }
  }
  return matchedKeys;
}

// check if version has a form of npm:packageName@version and
// key starts with /packageName/version
function versionIsAlias(
  key: string,
  versionExpr: string,
  lockfileVersion: number
): boolean {
  const PREFIX = 'npm:';
  if (!versionExpr.startsWith(PREFIX)) return false;

  const indexOfVersionSeparator = versionExpr.indexOf('@', PREFIX.length + 1);
  const packageName = versionExpr.slice(PREFIX.length, indexOfVersionSeparator);
  const version = versionExpr.slice(indexOfVersionSeparator + 1);

  return lockfileVersion < 6
    ? key.startsWith(`${packageName}/${version}`)
    : key.startsWith(`${packageName}@${version}`);
}

function mapRootSnapshot(
  packageJson: NormalizedPackageJson,
  rootImporters: Record<string, ProjectSnapshot>,
  packages: PackageSnapshots,
  packageIndex: PackageIndex,
  graph: ProjectGraph,
  workspaceModules: ReturnType<typeof getWorkspacePackagesFromGraph>,
  lockfileVersion: number,
  workspaceRoot: string,
  projectRoot: string | undefined
) {
  const catalogManager = getCatalogManager(workspaceRoot);
  const snapshot: ProjectSnapshot & Record<string, ResolvedDependencies> = {
    specifiers: {},
  };
  const importers: Record<string, string> = {};
  (
    [
      'dependencies',
      'optionalDependencies',
      'devDependencies',
      'peerDependencies',
    ] as const
  ).forEach((depType) => {
    const deps = packageJson[depType];
    if (deps) {
      Object.keys(deps).forEach((packageName) => {
        let version = deps[packageName];
        if (catalogManager?.isCatalogReference(version)) {
          const resolved = catalogManager.resolveCatalogReference(
            workspaceRoot,
            packageName,
            version
          );
          if (!resolved) {
            throw new Error(
              `Could not resolve catalog reference for package ${packageName}@${version}.`
            );
          }
          version = resolved;
        }

        if (
          resolveWorkspaceModuleDependency(
            workspaceModules,
            packageName,
            version,
            projectRoot,
            workspaceRoot
          )
        ) {
          // The app may declare the module under dependencies,
          // optionalDependencies, devDependencies, or peerDependencies. Route
          // the lockfile entry into the matching section; peerDependencies
          // collapse to dependencies to match the pruned manifest, which moves a
          // peer-declared workspace module into dependencies (pnpm rejects a
          // file: spec under peerDependencies).
          const targetSection =
            depType === 'optionalDependencies'
              ? 'optionalDependencies'
              : depType === 'devDependencies'
                ? 'devDependencies'
                : 'dependencies';
          let importerKeyForPackage: string | undefined;
          for (const [importerPath, importerSnapshot] of Object.entries(
            rootImporters
          )) {
            const workspaceDep =
              (importerSnapshot.dependencies &&
                importerSnapshot.dependencies[packageName]) ||
              (importerSnapshot.optionalDependencies &&
                importerSnapshot.optionalDependencies[packageName]) ||
              (importerSnapshot.devDependencies &&
                importerSnapshot.devDependencies[packageName]);
            if (workspaceDep) {
              importerKeyForPackage = posix.join(
                importerPath,
                workspaceDep.replace('link:', '')
              );
              break;
            }
          }
          // pnpm records no importer entry for a workspace peer when
          // autoInstallPeers is off, so fall back to the module's own root. The
          // pruned manifest still moves the peer into dependencies, so the root
          // importer must reference its directory package either way.
          importerKeyForPackage ??=
            workspaceModules.get(packageName)?.data.root;
          if (importerKeyForPackage) {
            importers[packageName] = importerKeyForPackage;
            // Specifier matches the app manifest's file: ref; the version is
            // the directory package key's ref (no leading `./`).
            snapshot.specifiers[packageName] =
              `file:./workspace_modules/${packageName}`;
            snapshot[targetSection] = snapshot[targetSection] || {};
            snapshot[targetSection][packageName] =
              `file:workspace_modules/${packageName}`;
          }
        } else {
          // peer dependencies are mapped to dependencies
          const section =
            depType === 'peerDependencies' ? 'dependencies' : depType;
          if (version.startsWith('link:')) {
            // A link: has no packages: entry, even when the graph has a node
            // for it, so the importer records the manifest value as is.
            snapshot.specifiers[packageName] = version;
            snapshot[section] = snapshot[section] || {};
            snapshot[section][packageName] = version;
            return;
          }
          const externalNodes = getExternalNodes(graph);
          let node: ProjectGraphExternalNode | undefined =
            externalNodes[`npm:${packageName}@${version}`] ||
            (externalNodes[`npm:${packageName}`] &&
            externalNodes[`npm:${packageName}`].data.version === version
              ? externalNodes[`npm:${packageName}`]
              : findNodeMatchingVersion(graph, packageName, version));
          // findLocalPathNode matches a `file:` dependency that the lookups
          // above miss, such as one relocated into the output
          if (!node && isLocalPathSpecifier(version)) {
            node = findLocalPathNode(graph, packageName, version);
          }
          if (!node) {
            throw new Error(
              `Could not find external node for package ${packageName}@${version}.`
            );
          }
          snapshot.specifiers[packageName] = version;
          snapshot[section] = snapshot[section] || {};
          // pnpm keys a package by its real name, so an aliased dependency's ref
          // carries the full key rather than the bare version the name-sharing
          // case uses. A local-path alias reaches here (an `npm:` one is matched
          // as an alias and already keeps its key), and dropping the name would
          // leave the ref pointing at no entry in the packages section.
          const aliased =
            lockfileVersion >= 9 && node.data.packageName !== packageName;
          snapshot[section][packageName] = findOriginalKeys(
            packages,
            packageIndex,
            node,
            lockfileVersion,
            { returnFullKey: aliased }
          )[0][0];
        }
      });
    }
  });

  Object.keys(snapshot).forEach((key) => {
    snapshot[key] = sortObjectByKeys(snapshot[key]);
  });

  return { snapshot, importers };
}

function findVersion(
  key: string,
  packageName: string,
  isV5: boolean,
  alias?: boolean
): string {
  if (isV5 && key.startsWith(`${packageName}/`)) {
    return getVersion(key, packageName);
  }
  // this matches v6 syntax and tarball packages
  if (key.startsWith(`${packageName}@`)) {
    return getVersion(key, packageName);
  }
  if (alias) {
    const aliasName = isV5
      ? key.slice(0, key.lastIndexOf('/'))
      : key.slice(0, key.indexOf('@', 2)); // we use 2 to ensure we don't catch the first @
    const version = getVersion(key, aliasName);
    return `npm:${aliasName}@${version}`;
  }
  // for tarball package the entire key is the version spec
  return key;
}

function getVersion(key: string, packageName: string): string {
  return key.slice(packageName.length + 1);
}

function extractNameFromKey(key: string, isV5: boolean): string {
  const versionSeparator = isV5 ? '/' : '@';

  if (key.startsWith('@')) {
    // Scoped package (e.g., "@babel/core@7.12.5" or "@babel/core/7.12.5")
    // Find the end of scope, then look for the first version separator after that
    const scopeEnd = key.indexOf('/');
    const sepIndex =
      scopeEnd === -1 ? -1 : key.indexOf(versionSeparator, scopeEnd + 1);
    return sepIndex === -1 ? key : key.slice(0, sepIndex);
  } else {
    // Non-scoped package (e.g., "react@7.12.5" or "react/7.12.5")
    const sepIndex = key.indexOf(versionSeparator);
    return sepIndex === -1 ? key : key.slice(0, sepIndex);
  }
}
