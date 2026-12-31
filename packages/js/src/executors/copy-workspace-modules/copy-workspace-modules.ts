import {
  detectPackageManager,
  type ExecutorContext,
  getPackageManagerVersion,
  logger,
  parseTargetString,
  type ProjectGraph,
  type ProjectGraphProjectNode,
  readJsonFile,
  workspaceRoot,
} from '@nx/devkit';
import {
  dropEmptyPeerDependencySections,
  getCatalogManager,
  getWorkspacePackagesFromGraph,
  hasTextBunLockfile,
  interpolate,
  movePeerDependencyToDependencies,
  relocatePrunedLocalPathSpec,
  resolveWorkspaceModuleDependency,
  warnUnshippableLocalPathSpec,
} from '@nx/devkit/internal';
import { type CopyWorkspaceModulesOptions } from './schema';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { lstatSync } from 'fs';
import { satisfies } from 'semver';
import { stripGlobToBaseDir } from '../../utils/strip-glob-to-base-dir';
import {
  TRANSITIVE_INSTALL_SECTIONS,
  WORKSPACE_MODULE_INSTALL_SECTIONS,
} from '../../utils/workspace-module-sections';

type CopiedManifest = {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  [key: string]: unknown;
};

// Resolve `catalog:` references in a copied module manifest to the version the
// workspace pinned. Only the sections pnpm installs for a `file:` directory
// dependency are resolved: a copied module's devDependencies are never
// installed, so a `catalog:` there is inert (pnpm leaves it untouched), and
// resolving it would abort the whole deploy build if that catalog entry does
// not exist. Returns whether anything changed.
function resolveCatalogReferences(
  packageJson: CopiedManifest,
  manager: ReturnType<typeof getCatalogManager>
): boolean {
  if (!manager) {
    return false;
  }
  let modified = false;
  for (const section of TRANSITIVE_INSTALL_SECTIONS) {
    const deps = packageJson[section];
    if (!deps) {
      continue;
    }
    for (const [name, version] of Object.entries(deps)) {
      if (!manager.isCatalogReference(version)) {
        continue;
      }
      const resolved = manager.resolveCatalogReference(
        workspaceRoot,
        name,
        version
      );
      if (!resolved) {
        throw new Error(
          `Could not resolve catalog reference for package ${name}@${version}.`
        );
      }
      deps[name] = resolved;
      modified = true;
    }
  }
  return modified;
}

// These pnpm versions resolve a copied module's `link:` spec from the install
// root, so a module-relative one can leave the dependency missing after a plain
// install. Later ones reject the install-root form in a frozen install.
const PNPM_INSTALL_ROOT_LINK_RANGE = '<11.28.7-0 || >=12.0.0-0 <12.8.0-0';

function pnpmResolvesLinksFromInstallRoot(): boolean {
  try {
    return satisfies(
      getPackageManagerVersion('pnpm', workspaceRoot),
      PNPM_INSTALL_ROOT_LINK_RANGE,
      { includePrerelease: true }
    );
  } catch {
    return false;
  }
}

export default async function copyWorkspaceModules(
  schema: CopyWorkspaceModulesOptions,
  context: ExecutorContext
) {
  logger.log('Copying Workspace Modules to Build Directory...');
  const outputDirectory = getOutputDir(schema, context);
  const packageJson = getPackageJson(schema, context);
  const { project } = parseTargetString(schema.buildTarget, context);
  createWorkspaceModules(outputDirectory);
  handleWorkspaceModules(
    outputDirectory,
    packageJson,
    context.projectGraph,
    context.projectGraph.nodes[project].data.root
  );
  logger.log('Success!');
  return { success: true };
}

function handleWorkspaceModules(
  outputDirectory: string,
  packageJson: {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  },
  projectGraph: ProjectGraph,
  projectRoot: string
) {
  if (
    !WORKSPACE_MODULE_INSTALL_SECTIONS.some((section) => packageJson[section])
  ) {
    return;
  }

  const workspaceModules = getWorkspacePackagesFromGraph(projectGraph);
  const catalogManager = getCatalogManager(workspaceRoot);
  // Only the pnpm and Bun prune paths tell a vendored package from a workspace
  // package of the same name. They also ship non-workspace local-path targets,
  // so their manifests get their file:/link: specs relocated, except for Bun
  // without the text bun.lock, whose output ships the manifest alone.
  const packageManager = detectPackageManager(workspaceRoot);
  const isPnpmWorkspace = packageManager === 'pnpm';
  const resolvesLocalPaths = isPnpmWorkspace || packageManager === 'bun';
  const relocatesLocalPaths =
    isPnpmWorkspace ||
    (packageManager === 'bun' && hasTextBunLockfile(workspaceRoot));
  const resolveModule = (name: string, spec: string, dependentRoot: string) =>
    resolvesLocalPaths
      ? resolveWorkspaceModuleDependency(
          workspaceModules,
          name,
          spec,
          dependentRoot,
          workspaceRoot
        )
      : workspaceModules.get(name);
  // Undefined until a `link:` spec needs it: detection can shell out to pnpm.
  let linksFromInstallRoot: boolean | undefined;
  const processedModules = new Set<string>();
  const workspaceModulesDir = join(outputDirectory, 'workspace_modules');

  function calculateRelativePath(
    fromPkgName: string,
    toPkgName: string
  ): string {
    const fromPath = join(workspaceModulesDir, fromPkgName);
    const toPath = join(workspaceModulesDir, toPkgName);
    const relativePath = relative(fromPath, toPath);

    // Ensure forward slashes for file: protocol (Windows compatibility)
    return relativePath.split(sep).join('/');
  }

  function processModule(
    pkgName: string,
    workspaceModuleProject: ProjectGraphProjectNode
  ): void {
    if (processedModules.has(pkgName)) {
      logger.verbose(`Skipping ${pkgName} (already processed).`);
      return;
    }

    processedModules.add(pkgName);

    logger.verbose(`Copying ${pkgName}.`);

    const workspaceModuleRoot = workspaceModuleProject.data.root;
    // data.root is workspace-root-relative in the graph, but may arrive
    // absolute; normalize so the local-path relocation math is in
    // workspace-root space.
    const moduleWsRelativeRoot = isAbsolute(workspaceModuleRoot)
      ? relative(workspaceRoot, workspaceModuleRoot).split(sep).join('/')
      : workspaceModuleRoot;
    const newWorkspaceModulePath = join(workspaceModulesDir, pkgName);

    // Copy the module, from the workspace root rather than the process cwd: a
    // graph root arrives workspace-relative in the common case.
    mkdirSync(newWorkspaceModulePath, { recursive: true });
    cpSync(join(workspaceRoot, moduleWsRelativeRoot), newWorkspaceModulePath, {
      filter: (src) => !src.includes('node_modules'),
      recursive: true,
    });

    logger.verbose(`Copied ${pkgName} successfully.`);

    // Read the copied module's package.json to process its dependencies
    const copiedPackageJsonPath = join(newWorkspaceModulePath, 'package.json');
    let copiedPackageJson: CopiedManifest;
    try {
      copiedPackageJson = JSON.parse(
        readFileSync(copiedPackageJsonPath, 'utf-8')
      );
    } catch (e) {
      logger.warn(
        `Could not read package.json for ${pkgName}: ${e instanceof Error ? e.message : String(e)}`
      );
      return;
    }

    // The standalone dist ships no catalog definition, so resolve any
    // `catalog:` references to the version the workspace pinned.
    let packageJsonModified = resolveCatalogReferences(
      copiedPackageJson,
      catalogManager
    );

    // Rewrite sibling workspace-module deps to file: paths and recurse. A peer
    // is moved into dependencies (pnpm rejects a file: spec under
    // peerDependencies), dropping its now-orphaned optional/required marker.
    for (const section of TRANSITIVE_INSTALL_SECTIONS) {
      const deps = copiedPackageJson[section];
      if (!deps) {
        continue;
      }
      for (const depName of Object.keys(deps)) {
        const depModule = resolveModule(
          depName,
          deps[depName],
          moduleWsRelativeRoot
        );
        if (depModule) {
          const fileSpec = `file:${calculateRelativePath(pkgName, depName)}`;
          if (section === 'peerDependencies') {
            movePeerDependencyToDependencies(
              copiedPackageJson,
              depName,
              fileSpec
            );
          } else {
            deps[depName] = fileSpec;
          }
          packageJsonModified = true;
          processModule(depName, depModule);
          continue;
        }
        // A non-workspace file:/link: dep must keep resolving after the module
        // moves.
        if (!relocatesLocalPaths) {
          continue;
        }
        const spec = deps[depName];
        const relocation = relocatePrunedLocalPathSpec(
          spec,
          moduleWsRelativeRoot,
          isPnpmWorkspace &&
            spec.startsWith('link:') &&
            (linksFromInstallRoot ??= pnpmResolvesLinksFromInstallRoot())
            ? ''
            : `workspace_modules/${pkgName}`
        );
        if (!relocation) {
          continue;
        }
        if (relocation.reason) {
          warnUnshippableLocalPathSpec(
            `"${spec}" in ${pkgName}`,
            relocation.reason
          );
        }
        if (section === 'peerDependencies' && isPnpmWorkspace) {
          // Moved even when the target cannot ship: pnpm rejects the spec here
          // either way.
          movePeerDependencyToDependencies(
            copiedPackageJson,
            depName,
            relocation.spec
          );
          packageJsonModified = true;
        } else if (!relocation.reason) {
          deps[depName] = relocation.spec;
          packageJsonModified = true;
        }
      }
    }
    dropEmptyPeerDependencySections(copiedPackageJson);
    // Bun resolves the devDependencies of a folder dependency the output
    // manifest lists, but the pruned lockfile leaves them out and a
    // `workspace:` one cannot resolve outside the workspace.
    if (packageManager === 'bun' && copiedPackageJson.devDependencies) {
      delete copiedPackageJson.devDependencies;
      packageJsonModified = true;
    }

    if (packageJsonModified) {
      writeFileSync(
        copiedPackageJsonPath,
        JSON.stringify(copiedPackageJson, null, 2)
      );
      logger.verbose(`Updated package.json for ${pkgName}.`);
    }
  }

  // Seed from every section the app declares a workspace module in. Copied
  // modules recurse over production sections only (see processModule).
  // processModule dedups via processedModules, so a module listed in several
  // sections is copied once.
  for (const section of WORKSPACE_MODULE_INSTALL_SECTIONS) {
    const deps = packageJson[section];
    if (!deps) {
      continue;
    }
    for (const [pkgName, spec] of Object.entries(deps)) {
      const workspaceModule = resolveModule(pkgName, spec, projectRoot);
      if (workspaceModule) {
        processModule(pkgName, workspaceModule);
      }
    }
  }
}

function createWorkspaceModules(outputDirectory: string) {
  mkdirSync(join(outputDirectory, 'workspace_modules'), { recursive: true });
}

function getPackageJson(
  schema: CopyWorkspaceModulesOptions,
  context: ExecutorContext
) {
  const target = parseTargetString(schema.buildTarget, context);
  const project = context.projectGraph.nodes[target.project].data;
  const packageJsonPath = join(workspaceRoot, project.root, 'package.json');
  if (!existsSync(packageJsonPath)) {
    throw new Error(`${packageJsonPath} does not exist.`);
  }

  const packageJson = readJsonFile(packageJsonPath);
  return packageJson;
}

function getOutputDir(
  schema: CopyWorkspaceModulesOptions,
  context: ExecutorContext
) {
  let outputDir = schema.outputPath;
  if (outputDir) {
    outputDir = normalizeOutputPath(outputDir);
    if (existsSync(outputDir)) {
      return outputDir;
    }
  }
  const target = parseTargetString(schema.buildTarget, context);
  const project = context.projectGraph.nodes[target.project].data;
  const buildTarget = project.targets?.[target.target];
  if (!buildTarget) {
    throw new Error(
      `Cannot find target '${target.target}' for project '${target.project}'.`
    );
  }
  let maybeOutputPath =
    buildTarget.outputs?.[0] ??
    buildTarget.options.outputPath ??
    buildTarget.options.outputDir;

  if (!maybeOutputPath) {
    throw new Error(
      `Could not infer an output directory from the '${schema.buildTarget}' target. Please provide 'outputPath'.`
    );
  }

  maybeOutputPath = interpolate(maybeOutputPath, {
    workspaceRoot,
    projectRoot: project.root,
    projectName: project.name,
    options: {
      ...(buildTarget.options ?? {}),
    },
  });

  outputDir = normalizeOutputPath(maybeOutputPath);
  if (!existsSync(outputDir)) {
    throw new Error(
      `The output directory '${outputDir}' inferred from the '${schema.buildTarget}' target does not exist.\nPlease ensure a build has run first, and that the path is correct. Otherwise, please provide 'outputPath'.`
    );
  }
  return outputDir;
}

function normalizeOutputPath(outputPath: string) {
  outputPath = stripGlobToBaseDir(outputPath);
  if (!outputPath.startsWith(workspaceRoot)) {
    outputPath = join(workspaceRoot, outputPath);
  }
  if (!lstatSync(outputPath).isDirectory()) {
    outputPath = dirname(outputPath);
  }
  return outputPath;
}
