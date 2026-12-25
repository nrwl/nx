import {
  createProjectGraphAsync,
  formatFiles,
  joinPathFragments,
  logger,
  parseJson,
  readNxJson,
  type ProjectGraph,
  type ProjectGraphProjectNode,
  type Tree,
} from '@nx/devkit';
import ignore from 'ignore';
import { applyEdits, modify } from 'jsonc-parser';
import { posix, resolve as resolveNative, win32 } from 'node:path';
import { dirname, normalize, relative } from 'node:path/posix';
import type { ExtendedConfigCacheEntry } from 'typescript';
import { assertSupportedTypescriptVersion } from '../../utils/assert-supported-typescript-version';
import {
  readTsConfig,
  readTsConfigWithoutFiles,
  SyncError,
  type SyncGeneratorResult,
  type TsConfigHost,
} from '@nx/devkit/internal';

interface Tsconfig {
  references?: Array<{ path: string }>;
  compilerOptions?: {
    paths?: Record<string, string[]>;
    rootDir?: string;
    outDir?: string;
  };
  nx?: {
    sync?: {
      ignoredReferences?: string[];
      ignoredDependencies?: string[];
    };
  };
}

const COMMON_RUNTIME_TS_CONFIG_FILE_NAMES = [
  'tsconfig.app.json',
  'tsconfig.lib.json',
  'tsconfig.build.json',
  'tsconfig.cjs.json',
  'tsconfig.esm.json',
  'tsconfig.runtime.json',
];

type GeneratorOptions = {
  runtimeTsConfigFileNames?: string[];
};

type NormalizedGeneratorOptions = Required<GeneratorOptions>;
type TsconfigInfoCaches = {
  composite: Map<string, boolean>;
  content: Map<string, string>;
  exists: Map<string, boolean>;
  extendedConfigs: Map<string, ExtendedConfigCacheEntry>;
  ignore?: ReturnType<typeof ignore>;
};
type ChangedFileDetails = {
  duplicates: Set<string>;
  missing: Set<string>;
  stale: Set<string>;
};
type ChangeType = keyof ChangedFileDetails;

export async function syncGenerator(tree: Tree): Promise<SyncGeneratorResult> {
  assertSupportedTypescriptVersion(tree);

  // Ensure that the plugin has been wired up in nx.json
  const nxJson = readNxJson(tree);

  const tsconfigInfoCaches: TsconfigInfoCaches = {
    composite: new Map(),
    content: new Map(),
    exists: new Map(),
    extendedConfigs: new Map(),
  };
  // Root tsconfig containing project references for the whole workspace
  const rootTsconfigPath = 'tsconfig.json';
  if (!tsconfigExists(tree, tsconfigInfoCaches, rootTsconfigPath)) {
    throw new SyncError('Missing root "tsconfig.json"', [
      `A "tsconfig.json" file must exist in the workspace root in order to sync the project graph information to the TypeScript configuration files.`,
    ]);
  }

  const stringifiedRootJsonContents = readRawTsconfigContents(
    tree,
    tsconfigInfoCaches,
    rootTsconfigPath
  );
  const rootTsconfig = parseJson<Tsconfig>(stringifiedRootJsonContents);
  const projectGraph = await createProjectGraphAsync();
  const projectRoots = new Set<string>();

  const tsconfigProjectNodeValues = Object.values(projectGraph.nodes).filter(
    (node) => {
      projectRoots.add(node.data.root);
      const projectTsconfigPath = joinPathFragments(
        node.data.root,
        'tsconfig.json'
      );
      return tsconfigExists(tree, tsconfigInfoCaches, projectTsconfigPath);
    }
  );

  const toTreePath = (path: string) => toWorkspaceRelativePath(tree.root, path);

  const tsSysFromTree: TsConfigHost = {
    getCurrentDirectory: () => tree.root,
    fileExists(path) {
      return tsconfigExists(tree, tsconfigInfoCaches, toTreePath(path));
    },
    readFile(path) {
      const treePath = toTreePath(path);
      return tsconfigExists(tree, tsconfigInfoCaches, treePath)
        ? readRawTsconfigContents(tree, tsconfigInfoCaches, treePath)
        : undefined;
    },
  };

  // Track if any changes were made to the tsconfig files. We check the changes
  // made by this generator to know if the TS config is out of sync with the
  // project graph. Therefore, we don't format the files if there were no changes
  // to avoid potential format-only changes that can lead to false positives.
  const changedFiles = new Map<string, ChangedFileDetails>();

  if (tsconfigProjectNodeValues.length > 0) {
    const referencesSet = new Set<string>();
    const rootPathCounts = new Map<string, number>();
    for (const ref of rootTsconfig.references ?? []) {
      // reference path is relative to the tsconfig file
      const resolvedRefPath = getTsConfigPathFromReferencePath(
        rootTsconfigPath,
        ref.path
      );
      const normalizedPath = normalizeReferencePath(ref.path);

      // Track duplicates
      const currentCount = (rootPathCounts.get(normalizedPath) || 0) + 1;
      rootPathCounts.set(normalizedPath, currentCount);
      if (currentCount === 2) {
        addChangedFile(
          changedFiles,
          rootTsconfigPath,
          resolvedRefPath,
          'duplicates'
        );
      }

      if (currentCount > 1) {
        // Skip duplicate processing - only process first occurrence
        continue;
      }

      if (tsconfigExists(tree, tsconfigInfoCaches, resolvedRefPath)) {
        // we only keep the references that still exist
        referencesSet.add(normalizedPath);
      } else {
        addChangedFile(
          changedFiles,
          rootTsconfigPath,
          resolvedRefPath,
          'stale'
        );
      }
    }

    for (const node of tsconfigProjectNodeValues) {
      const normalizedPath = normalizeReferencePath(node.data.root);
      // Skip the root tsconfig itself
      if (
        node.data.root !== '.' &&
        !referencesSet.has(normalizedPath) &&
        hasCompositeEnabled(
          tsSysFromTree,
          tsconfigInfoCaches,
          toFullProjectReferencePath(node.data.root)
        )
      ) {
        referencesSet.add(normalizedPath);
        addChangedFile(
          changedFiles,
          rootTsconfigPath,
          toFullProjectReferencePath(node.data.root),
          'missing'
        );
      }
    }

    if (changedFiles.size > 0) {
      const updatedReferences = Array.from(referencesSet)
        // Check composite is true in the internal reference before proceeding.
        // A reference can name a tsconfig file directly rather than a directory.
        .filter((ref) =>
          hasCompositeEnabled(
            tsSysFromTree,
            tsconfigInfoCaches,
            toFullProjectReferencePath(ref)
          )
        )
        .map((ref) => ({
          path: `./${ref}`,
        }));
      patchTsconfigJsonReferences(
        tree,
        tsconfigInfoCaches,
        rootTsconfigPath,
        updatedReferences
      );
    }
  }

  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  const userOptions = nxJson.sync?.generatorOptions?.[
    '@nx/js:typescript-sync'
  ] as GeneratorOptions | undefined;
  const { runtimeTsConfigFileNames }: NormalizedGeneratorOptions = {
    runtimeTsConfigFileNames:
      userOptions?.runtimeTsConfigFileNames ??
      COMMON_RUNTIME_TS_CONFIG_FILE_NAMES,
  };

  const collectedDependencies = new Map<string, ProjectGraphProjectNode[]>();
  for (const projectName of Object.keys(projectGraph.dependencies)) {
    if (
      !projectGraph.nodes[projectName] ||
      projectGraph.nodes[projectName].data.root === '.'
    ) {
      continue;
    }

    // Get the source project nodes for the source and target
    const sourceProjectNode = projectGraph.nodes[projectName];

    // Find the relevant tsconfig file for the source project
    const sourceProjectTsconfigPath = joinPathFragments(
      sourceProjectNode.data.root,
      'tsconfig.json'
    );
    if (!tsconfigExists(tree, tsconfigInfoCaches, sourceProjectTsconfigPath)) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        logger.warn(
          `Skipping project "${projectName}" as there is no tsconfig.json file found in the project root "${sourceProjectNode.data.root}".`
        );
      }
      continue;
    }

    // Collect the dependencies of the source project
    const dependencies = collectProjectDependencies(
      projectName,
      projectGraph,
      collectedDependencies
    );

    let foundRuntimeTsConfig = false;
    for (const runtimeTsConfigFileName of runtimeTsConfigFileNames) {
      const runtimeTsConfigPath = joinPathFragments(
        sourceProjectNode.data.root,
        runtimeTsConfigFileName
      );
      if (!tsconfigExists(tree, tsconfigInfoCaches, runtimeTsConfigPath)) {
        continue;
      }

      foundRuntimeTsConfig = true;

      // Update project references for the runtime tsconfig
      updateTsConfigReferences(
        tree,
        tsSysFromTree,
        tsconfigInfoCaches,
        runtimeTsConfigPath,
        dependencies,
        sourceProjectNode.data.root,
        projectRoots,
        changedFiles,
        runtimeTsConfigFileName,
        runtimeTsConfigFileNames
      );
    }

    // We keep the project references in the tsconfig.json file if it has files
    // or if we don't find a runtime tsconfig file, otherwise we don't need to
    // duplicate the project references in the tsconfig.json file
    let keepReferencesInTsconfigJson = true;
    if (foundRuntimeTsConfig) {
      const sourceProjectTsconfig = readTsConfig(
        resolveNative(tree.root, sourceProjectTsconfigPath),
        tsSysFromTree,
        tsconfigInfoCaches.extendedConfigs
      );
      keepReferencesInTsconfigJson = sourceProjectTsconfig.fileNames.length > 0;
    }

    updateTsConfigReferences(
      tree,
      tsSysFromTree,
      tsconfigInfoCaches,
      sourceProjectTsconfigPath,
      keepReferencesInTsconfigJson ? dependencies : [],
      sourceProjectNode.data.root,
      projectRoots,
      changedFiles
    );
  }

  if (changedFiles.size > 0) {
    await formatFiles(tree);

    const outOfSyncDetails: string[] = [];
    for (const [filePath, details] of changedFiles) {
      outOfSyncDetails.push(`${filePath}:`);
      if (details.missing.size > 0) {
        outOfSyncDetails.push(
          `  - Missing references: ${Array.from(details.missing).join(', ')}`
        );
      }
      if (details.stale.size > 0) {
        outOfSyncDetails.push(
          `  - Stale references: ${Array.from(details.stale).join(', ')}`
        );
      }
      if (details.duplicates.size > 0) {
        outOfSyncDetails.push(
          `  - Duplicate references: ${Array.from(details.duplicates).join(
            ', '
          )}`
        );
      }
    }

    return {
      outOfSyncMessage:
        'Some TypeScript configuration files are missing project references to the projects they depend on, contain stale project references, or have duplicate project references.',
      outOfSyncDetails,
    };
  }
}

export default syncGenerator;

/**
 * Within the context of a sync generator, performance is a key concern,
 * so avoid FS interactions whenever possible.
 */
function readRawTsconfigContents(
  tree: Tree,
  tsconfigInfoCaches: TsconfigInfoCaches,
  tsconfigPath: string
): string {
  const cached = tsconfigInfoCaches.content.get(tsconfigPath);
  if (cached !== undefined) {
    return cached;
  }

  const content = tree.read(tsconfigPath, 'utf-8');
  if (content === null) {
    throw new Error(`Cannot find "${tsconfigPath}".`);
  }
  tsconfigInfoCaches.content.set(tsconfigPath, content);

  return content;
}

/**
 * Within the context of a sync generator, performance is a key concern,
 * so avoid FS interactions whenever possible.
 */
function tsconfigExists(
  tree: Tree,
  tsconfigInfoCaches: TsconfigInfoCaches,
  tsconfigPath: string
): boolean {
  let exists = tsconfigInfoCaches.exists.get(tsconfigPath);
  if (exists === undefined) {
    exists = tree.exists(tsconfigPath);
    tsconfigInfoCaches.exists.set(tsconfigPath, exists);
  }

  return exists;
}

function updateTsConfigReferences(
  tree: Tree,
  tsSysFromTree: TsConfigHost,
  tsconfigInfoCaches: TsconfigInfoCaches,
  tsConfigPath: string,
  dependencies: ProjectGraphProjectNode[],
  projectRoot: string,
  projectRoots: Set<string>,
  changedFiles: Map<string, ChangedFileDetails>,
  runtimeTsConfigFileName?: string,
  possibleRuntimeTsConfigFileNames?: string[]
): void {
  const stringifiedJsonContents = readRawTsconfigContents(
    tree,
    tsconfigInfoCaches,
    tsConfigPath
  );
  const tsConfig = parseJson<Tsconfig>(stringifiedJsonContents);
  const ignoredReferences = new Set(tsConfig.nx?.sync?.ignoredReferences ?? []);
  const ignoredDependencies = new Set(
    tsConfig.nx?.sync?.ignoredDependencies ?? []
  );

  // We have at least one dependency so we can safely set it to an empty array if not already set
  const references = [];
  const originalReferencesSet = new Set<string>();
  const newReferencesSet = new Set<string>();
  const pathCounts = new Map<string, number>();
  let hasChanges = false;

  for (const ref of tsConfig.references ?? []) {
    const normalizedPath = normalizeReferencePath(ref.path);
    originalReferencesSet.add(normalizedPath);

    // Track duplicates
    const currentCount = (pathCounts.get(normalizedPath) || 0) + 1;
    pathCounts.set(normalizedPath, currentCount);
    if (currentCount === 2) {
      const resolvedRefPath = getTsConfigPathFromReferencePath(
        tsConfigPath,
        normalizedPath
      );
      addChangedFile(changedFiles, tsConfigPath, resolvedRefPath, 'duplicates');
      hasChanges = true;
    }

    if (currentCount > 1) {
      // Skip duplicate processing - only process first occurrence
      continue;
    }

    if (ignoredReferences.has(ref.path)) {
      // we keep the user-defined ignored references
      references.push(ref);
      newReferencesSet.add(normalizedPath);
      continue;
    }

    // reference path is relative to the tsconfig file
    const resolvedRefPath = getTsConfigPathFromReferencePath(
      tsConfigPath,
      ref.path
    );
    if (
      isProjectReferenceWithinNxProject(
        resolvedRefPath,
        projectRoot,
        projectRoots
      ) ||
      isProjectReferenceIgnored(tree, tsconfigInfoCaches, resolvedRefPath)
    ) {
      // we keep all references within the current Nx project or that are ignored
      references.push(ref);
      newReferencesSet.add(normalizedPath);
    }
  }

  for (const dep of dependencies) {
    if (ignoredDependencies.has(dep.name)) {
      // The user has explicitly opted out of this dependency edge, typically
      // to break a circular project reference graph that the project graph
      // intentionally allows.
      continue;
    }
    // Ensure the project reference for the target is set if we can find the
    // relevant tsconfig file
    let referencePath: string | undefined;
    if (runtimeTsConfigFileName) {
      const runtimeTsConfigPath = joinPathFragments(
        dep.data.root,
        runtimeTsConfigFileName
      );
      if (tsconfigExists(tree, tsconfigInfoCaches, runtimeTsConfigPath)) {
        // Check composite is true in the dependency runtime tsconfig file before proceeding
        if (
          !hasCompositeEnabled(
            tsSysFromTree,
            tsconfigInfoCaches,
            runtimeTsConfigPath
          )
        ) {
          continue;
        }
        referencePath = runtimeTsConfigPath;
      } else {
        // Check for other possible runtime tsconfig file names
        // TODO(leo): should we check if there are more than one runtime tsconfig files and throw an error?
        for (const possibleRuntimeTsConfigFileName of possibleRuntimeTsConfigFileNames ??
          []) {
          const possibleRuntimeTsConfigPath = joinPathFragments(
            dep.data.root,
            possibleRuntimeTsConfigFileName
          );
          if (
            tsconfigExists(
              tree,
              tsconfigInfoCaches,
              possibleRuntimeTsConfigPath
            )
          ) {
            // Check composite is true in the dependency runtime tsconfig file before proceeding
            if (
              !hasCompositeEnabled(
                tsSysFromTree,
                tsconfigInfoCaches,
                possibleRuntimeTsConfigPath
              )
            ) {
              continue;
            }
            referencePath = possibleRuntimeTsConfigPath;
            break;
          }
        }
      }
    } else {
      // Check composite is true in the dependency tsconfig.json file before proceeding
      if (
        !hasCompositeEnabled(
          tsSysFromTree,
          tsconfigInfoCaches,
          joinPathFragments(dep.data.root, 'tsconfig.json')
        )
      ) {
        continue;
      }
    }
    if (!referencePath) {
      if (
        tsconfigExists(
          tree,
          tsconfigInfoCaches,
          joinPathFragments(dep.data.root, 'tsconfig.json')
        )
      ) {
        referencePath = dep.data.root;
      } else {
        continue;
      }
    }
    const relativePathToTargetRoot = relative(projectRoot, referencePath);
    if (!newReferencesSet.has(relativePathToTargetRoot)) {
      newReferencesSet.add(relativePathToTargetRoot);
      // Make sure we unshift rather than push so that dependencies are built in the right order by TypeScript when it is run directly from the root of the workspace
      references.unshift({ path: relativePathToTargetRoot });
    }
    if (!originalReferencesSet.has(relativePathToTargetRoot)) {
      hasChanges = true;
      addChangedFile(
        changedFiles,
        tsConfigPath,
        toFullProjectReferencePath(referencePath),
        'missing'
      );
    }
  }

  for (const ref of originalReferencesSet) {
    if (!newReferencesSet.has(ref)) {
      addChangedFile(
        changedFiles,
        tsConfigPath,
        toFullProjectReferencePath(joinPathFragments(projectRoot, ref)),
        'stale'
      );
    }
  }

  hasChanges ||= newReferencesSet.size !== originalReferencesSet.size;

  if (hasChanges) {
    patchTsconfigJsonReferences(
      tree,
      tsconfigInfoCaches,
      tsConfigPath,
      references
    );
  }
}

// TODO(leo): follow up with the TypeScript team to confirm if we really need
// to reference transitive dependencies.
// Collect the dependencies of a project recursively sorted from root to leaf
function collectProjectDependencies(
  projectName: string,
  projectGraph: ProjectGraph,
  collectedDependencies: Map<string, ProjectGraphProjectNode[]>
): ProjectGraphProjectNode[] {
  const collected = collectedDependencies.get(projectName);
  if (collected) {
    // We've already collected the dependencies for this project
    return collected;
  }

  const dependencies: ProjectGraphProjectNode[] = [];
  collectedDependencies.set(projectName, dependencies);

  for (const dep of projectGraph.dependencies[projectName]) {
    const targetProjectNode = projectGraph.nodes[dep.target];
    if (!targetProjectNode || dep.type === 'implicit') {
      // It's an npm or an implicit dependency
      continue;
    }

    // Add the target project node to the list of dependencies for the current project
    if (!dependencies.some((d) => d.name === targetProjectNode.name)) {
      dependencies.push(targetProjectNode);
    }

    if (process.env.NX_ENABLE_TS_SYNC_TRANSITIVE_DEPENDENCIES !== 'true') {
      continue;
    }

    // Recursively get the dependencies of the target project
    const transitiveDependencies = collectProjectDependencies(
      dep.target,
      projectGraph,
      collectedDependencies
    );
    for (const transitiveDep of transitiveDependencies) {
      if (!dependencies.some((d) => d.name === transitiveDep.name)) {
        dependencies.push(transitiveDep);
      }
    }
  }

  return dependencies;
}

// Normalize the paths to strip leading `./` and trailing `/tsconfig.json`
function normalizeReferencePath(path: string): string {
  return normalize(path)
    .replace(/\/tsconfig.json$/, '')
    .replace(/^\.\//, '');
}

function toFullProjectReferencePath(path: string): string {
  const normalizedPath = normalizeReferencePath(path);

  return normalizedPath.endsWith('.json')
    ? normalizedPath
    : joinPathFragments(normalizedPath, 'tsconfig.json');
}

function isProjectReferenceWithinNxProject(
  refTsConfigPath: string,
  projectRoot: string,
  projectRoots: Set<string>
): boolean {
  let currentPath = getTsConfigDirName(refTsConfigPath);

  if (relative(projectRoot, currentPath).startsWith('..')) {
    // it's outside of the project root, so it's an external project reference
    return false;
  }

  while (currentPath !== projectRoot) {
    if (projectRoots.has(currentPath)) {
      // it's inside a nested project root, so it's and external project reference
      return false;
    }
    currentPath = dirname(currentPath);
  }

  // it's inside the project root, so it's an internal project reference
  return true;
}

function isProjectReferenceIgnored(
  tree: Tree,
  tsconfigInfoCaches: TsconfigInfoCaches,
  refTsConfigPath: string
): boolean {
  if (!tsconfigInfoCaches.ignore) {
    const ig = ignore();
    const gitignore = tree.read('.gitignore', 'utf-8');
    if (gitignore !== null) {
      ig.add('.git');
      ig.add(gitignore);
    }
    const nxignore = tree.read('.nxignore', 'utf-8');
    if (nxignore !== null) {
      ig.add(nxignore);
    }
    tsconfigInfoCaches.ignore = ig;
  }

  return tsconfigInfoCaches.ignore.ignores(refTsConfigPath);
}

function getTsConfigDirName(tsConfigPath: string): string {
  return tsConfigPath.endsWith('.json')
    ? dirname(tsConfigPath)
    : normalize(tsConfigPath);
}

function getTsConfigPathFromReferencePath(
  ownerTsConfigPath: string,
  referencePath: string
): string {
  const resolvedRefPath = joinPathFragments(
    dirname(ownerTsConfigPath),
    referencePath
  );

  return resolvedRefPath.endsWith('.json')
    ? resolvedRefPath
    : joinPathFragments(resolvedRefPath, 'tsconfig.json');
}

/**
 * Minimally patch just the "references" property within the tsconfig file at a given path.
 * This allows comments in other sections of the file to remain intact when syncing is run.
 */
function patchTsconfigJsonReferences(
  tree: Tree,
  tsconfigInfoCaches: TsconfigInfoCaches,
  tsconfigPath: string,
  updatedReferences: { path: string }[]
) {
  const stringifiedJsonContents = readRawTsconfigContents(
    tree,
    tsconfigInfoCaches,
    tsconfigPath
  );
  const edits = modify(
    stringifiedJsonContents,
    ['references'],
    updatedReferences,
    { formattingOptions: { keepLines: true, insertSpaces: true, tabSize: 2 } }
  );
  const updatedJsonContents = applyEdits(stringifiedJsonContents, edits);
  // The final contents will be formatted by formatFiles() later
  tree.write(tsconfigPath, updatedJsonContents);
}

function hasCompositeEnabled(
  tsSysFromTree: TsConfigHost,
  tsconfigInfoCaches: TsconfigInfoCaches,
  tsconfigPath: string
): boolean {
  let composite = tsconfigInfoCaches.composite.get(tsconfigPath);
  if (composite === undefined) {
    // A relative path makes TypeScript resolve a package `extends` from the
    // current directory, so pass the absolute path in the workspace instead.
    const parsed = readTsConfigWithoutFiles(
      resolveNative(tsSysFromTree.getCurrentDirectory!(), tsconfigPath),
      tsSysFromTree,
      tsconfigInfoCaches.extendedConfigs
    );
    composite = parsed.options.composite === true;
    tsconfigInfoCaches.composite.set(tsconfigPath, composite);
  }

  return composite;
}

function addChangedFile(
  changedFiles: Map<string, ChangedFileDetails>,
  filePath: string,
  referencePath: string,
  type: ChangeType
) {
  let details = changedFiles.get(filePath);
  if (!details) {
    details = {
      duplicates: new Set(),
      missing: new Set(),
      stale: new Set(),
    };
    changedFiles.set(filePath, details);
  }

  details[type].add(referencePath);
}

/**
 * Maps a path TypeScript hands to the config host back to a workspace-relative
 * POSIX path. Windows paths are compared with `win32`, which treats `\` and
 * `/` alike and ignores case, so a `tree.root` with backslashes still matches
 * the forward-slash paths TypeScript produces. Relative paths are already
 * workspace-relative, and a path outside the workspace is returned unchanged.
 */
export function toWorkspaceRelativePath(root: string, path: string): string {
  const isWindowsRoot = /^[a-zA-Z]:[\\/]|^\\\\/.test(root);
  const pathOps = isWindowsRoot ? win32 : posix;
  if (!pathOps.isAbsolute(path)) {
    return path;
  }
  // `relative` respects the segment boundary, so a sibling of the root is not
  // taken for a path inside it.
  const rel = pathOps.relative(root, path);
  if (
    rel === '..' ||
    rel.startsWith(`..${pathOps.sep}`) ||
    pathOps.isAbsolute(rel)
  ) {
    return path;
  }
  return (isWindowsRoot ? rel.replace(/\\/g, '/') : rel) || '.';
}
