import {
  detectPackageManager,
  globAsync,
  readJson,
  readNxJson,
  type Tree,
  writeJson,
} from '@nx/devkit';
import { getCatalogManager, type PackageJson } from '@nx/devkit/internal';
import { dirname, join } from 'node:path/posix';
import picomatch = require('picomatch');
import { intersects, minVersion, subset, validRange } from 'semver';
import {
  getPackageManagerWorkspacesPatterns,
  isUsingPackageManagerWorkspaces,
} from '../../utils/package-manager-workspaces';

const GUIDE_URL = 'https://nx.dev/docs/kb/typescript-7';
const INSTALL_URL = `${GUIDE_URL}#install-typescript-60-and-typescript-70`;
const SWITCH_URL = `${GUIDE_URL}#switch-from-the-tsgo-compiler`;

// TypeScript's side-by-side install: `typescript` keeps the TypeScript 6 API
// and exposes `tsc6`, and `@typescript/native` provides TypeScript 7's `tsc`.
const TYPESCRIPT_6_SPEC = 'npm:@typescript/typescript6@^6.0.2';
const TYPESCRIPT_7_NAME = '@typescript/native';
const TYPESCRIPT_7_RANGE = '^7.0.2';
const TYPESCRIPT_7_SPEC = `npm:typescript@${TYPESCRIPT_7_RANGE}`;

const TYPESCRIPT_6_RANGE = '>=6.0.0-0 <7.0.0-0';
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
] as const;

type Installation =
  | { kind: 'blocked'; reason: string }
  | {
      kind: 'installed';
      updatedFiles: string[];
      triggersInstall: boolean;
      skippedFiles: string[];
      pnpmOverride: boolean;
    };

export default async function switchFromTsgoCompiler(tree: Tree) {
  const registrations = findTsgoRegistrations(tree);
  if (!registrations.length) {
    return { skipAgentic: true };
  }

  const deprecation = `The \`compiler: 'tsgo'\` option of @nx/js/typescript in nx.json is deprecated and will be removed in Nx 25. It runs \`tsgo\` from @typescript/native-preview, whose last build was published in July 2026. TypeScript 7 ships that compiler as \`tsc\`.`;
  const installation = await installTypeScript7(tree);
  if (installation.kind === 'blocked') {
    return {
      nextSteps: [`${deprecation} ${installation.reason}`],
      skipAgentic: true,
    };
  }

  const nextSteps: string[] = [];
  const agentContext = [
    `nx.json sets \`compiler: 'tsgo'\` on the @nx/js/typescript registrations at these indexes of \`plugins\`: ${registrations.join(', ')}.`,
  ];
  if (installation.updatedFiles.length) {
    const updated = `The migration updated the TypeScript dependency declarations in ${installation.updatedFiles.join(', ')} to install TypeScript 7 next to TypeScript 6. "typescript" now installs @typescript/typescript6, which keeps the TypeScript 6 API and exposes it as \`tsc6\`, and "${TYPESCRIPT_7_NAME}" installs TypeScript 7 as \`tsc\`.`;
    nextSteps.push(updated);
    agentContext.push(updated);
  }
  if (installation.pnpmOverride) {
    const override = `The \`overrides\` of pnpm-workspace.yaml pin "typescript", which the migration didn't change. Set it to "${TYPESCRIPT_6_SPEC}" so pnpm installs the same TypeScript 6 package everywhere.`;
    nextSteps.push(override);
    agentContext.push(override);
  }
  if (installation.skippedFiles.length) {
    const skipped = `The migration couldn't parse ${installation.skippedFiles.join(', ')}, so it didn't change the TypeScript dependencies there. Projects that install TypeScript from these files can still run TypeScript 6.`;
    nextSteps.push(skipped);
    agentContext.push(skipped);
  }
  if (installation.updatedFiles.length && !installation.triggersInstall) {
    nextSteps.push(
      `${deprecation} These changes don't touch the root dependencies, so \`nx migrate\` may not install them. Run your package manager's install, then remove the option once the typecheck and build tasks of every project run \`tsc\` from TypeScript 7: ${SWITCH_URL}`
    );
    return { nextSteps, skipAgentic: true };
  }
  nextSteps.push(
    `${deprecation} Remove the option once the typecheck and build tasks of every project run \`tsc\` from TypeScript 7: ${SWITCH_URL}`
  );

  return { nextSteps, agentContext };
}

function findTsgoRegistrations(tree: Tree): number[] {
  return (readNxJson(tree)?.plugins ?? []).flatMap((plugin, index) =>
    plugin &&
    typeof plugin !== 'string' &&
    plugin.plugin === '@nx/js/typescript' &&
    (plugin.options as { compiler?: string } | undefined)?.compiler === 'tsgo'
      ? [index]
      : []
  );
}

/**
 * Installs TypeScript 7 next to TypeScript 6, the way the TypeScript 7 guide
 * describes. Changes nothing when a precondition fails.
 */
async function installTypeScript7(tree: Tree): Promise<Installation> {
  const root = tryReadJson(tree, 'package.json');
  if (!root) {
    return {
      kind: 'blocked',
      reason: `The migration couldn't parse the root package.json, so it didn't install TypeScript 7. Install it next to TypeScript 6, then switch: ${INSTALL_URL}`,
    };
  }

  const catalogManager = getCatalogManager(tree.root);
  const resolve = (name: string, spec: string): string | null =>
    catalogManager?.isCatalogReference(spec)
      ? catalogManager.resolveCatalogReference(tree, name, spec)
      : spec;

  const rootSpec = findDependency(root, 'typescript');
  const rootVersion = rootSpec && resolve('typescript', rootSpec);
  if (
    !rootVersion ||
    !(isTypeScript6Package(rootVersion) || isWithin(rootVersion, subset))
  ) {
    return {
      kind: 'blocked',
      reason: `The migration installs TypeScript 7 only next to TypeScript 6, and the root package.json declares "typescript" as ${rootVersion ? `"${rootVersion}"` : 'nothing'}. Update TypeScript to 6.0, then install TypeScript 7 next to it: ${INSTALL_URL}`,
    };
  }

  const hasTypeScript7 = DEPENDENCY_SECTIONS.some((section) =>
    Object.entries(root[section] ?? {}).some(
      ([name, spec]) =>
        typeof spec === 'string' && isTypeScript7Alias(resolve(name, spec))
    )
  );
  const takenAlias = findDependency(root, TYPESCRIPT_7_NAME);
  if (!hasTypeScript7 && takenAlias) {
    return {
      kind: 'blocked',
      reason: `The root package.json declares "${TYPESCRIPT_7_NAME}" as "${takenAlias}", the name the migration installs TypeScript 7 under. Install TypeScript 7 next to TypeScript 6 by hand, then switch: ${INSTALL_URL}`,
    };
  }

  const packageManager = detectPackageManager(tree.root);
  const manifests: Array<{ path: string; json: PackageJson }> = [
    { path: 'package.json', json: root },
  ];
  const skippedFiles: string[] = [];
  const patterns = isUsingPackageManagerWorkspaces(tree)
    ? getPackageManagerWorkspacesPatterns(tree)
    : [];
  const included = patterns.filter((p) => !p.startsWith('!'));
  const isExcluded = picomatch(
    patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1))
  );
  if (included.length) {
    const paths = (await globAsync(tree, included)).filter(
      (p) => p !== 'package.json' && !isExcluded(p)
    );
    for (const path of paths.sort()) {
      const json = tryReadJson(tree, path);
      if (json) {
        manifests.push({ path, json });
      } else {
        skippedFiles.push(path);
      }
    }
  }

  if (!hasTypeScript7 && failsInstallOnUnmetPeers(tree, packageManager)) {
    const dependents = findTypeScript7PeerDependents(tree, manifests);
    if (dependents.length) {
      return {
        kind: 'blocked',
        reason: `${dependents.join(', ')} declare${dependents.length === 1 ? 's' : ''} a peer dependency on "${TYPESCRIPT_7_NAME}" that TypeScript ${TYPESCRIPT_7_RANGE} may not satisfy, and ${packageManager} fails the install when it isn't satisfied. Install TypeScript 7 next to TypeScript 6 once a TypeScript 7 release satisfies it, then switch: ${INSTALL_URL}`,
      };
    }
  }

  // `nx migrate` installs after a migration only when the root dependencies,
  // devDependencies or catalogs change.
  const rootDependencies = () =>
    JSON.stringify([root.dependencies, root.devDependencies]);
  const rootDependenciesBefore = rootDependencies();
  const catalogUpdates = new Map<string, string | undefined>();
  const updatedFiles = new Set<string>();
  const rewrite = (
    path: string,
    deps: Record<string, unknown> | undefined,
    key = 'typescript'
  ) => {
    const spec = deps?.[key];
    if (!deps || typeof spec !== 'string') {
      return;
    }
    const catalogRef = catalogManager?.isCatalogReference(spec)
      ? catalogManager.parseCatalogReference(spec)
      : null;
    if (catalogRef) {
      const version = resolve('typescript', spec);
      if (version && isWithin(version, intersects)) {
        catalogUpdates.set(
          catalogRef.catalogName ?? '',
          catalogRef.catalogName
        );
      }
    } else if (isWithin(spec, intersects)) {
      deps[key] = TYPESCRIPT_6_SPEC;
      updatedFiles.add(path);
    }
  };

  for (const { path, json } of manifests) {
    for (const section of DEPENDENCY_SECTIONS) {
      rewrite(path, json[section]);
    }
    if (
      packageManager === 'pnpm' &&
      path !== 'package.json' &&
      typeof json.peerDependencies?.typescript === 'string' &&
      isWithin(json.peerDependencies.typescript, intersects) &&
      !findDependency(json, 'typescript')
    ) {
      // pnpm installs a missing peer in the package's own node_modules, whose
      // `tsc` then shadows TypeScript 7's for that package's tasks.
      addDevDependency(
        json,
        'typescript',
        catalogManager?.isCatalogReference(rootSpec!)
          ? rootSpec!
          : TYPESCRIPT_6_SPEC
      );
      updatedFiles.add(path);
    }
  }
  for (const overrides of [
    root.overrides,
    root.resolutions,
    root.pnpm?.overrides,
  ]) {
    for (const [key, value] of Object.entries(overrides ?? {})) {
      if (!isTypeScriptOverrideKey(key)) {
        continue;
      }
      // npm's object form pins the package's own version under ".".
      if (value && typeof value === 'object') {
        rewrite('package.json', value, '.');
      } else {
        rewrite('package.json', overrides, key);
      }
    }
  }
  if (!hasTypeScript7) {
    addDevDependency(root, TYPESCRIPT_7_NAME, TYPESCRIPT_7_SPEC);
    updatedFiles.add('package.json');
  }

  for (const { path, json } of manifests) {
    if (updatedFiles.has(path)) {
      writeJson(tree, path, json);
    }
  }
  if (catalogUpdates.size) {
    catalogManager!.updateCatalogVersions(
      tree,
      [...catalogUpdates.values()].map((catalogName) => ({
        packageName: 'typescript',
        version: TYPESCRIPT_6_SPEC,
        catalogName,
      }))
    );
    updatedFiles.add(catalogManager!.getCatalogDefinitionFilePaths()[0]);
  }

  return {
    kind: 'installed',
    updatedFiles: [...updatedFiles],
    triggersInstall:
      catalogUpdates.size > 0 || rootDependencies() !== rootDependenciesBefore,
    skippedFiles,
    pnpmOverride: hasPnpmWorkspaceTypeScriptOverride(tree),
  };
}

function findDependency(json: PackageJson, name: string): string | undefined {
  for (const section of DEPENDENCY_SECTIONS) {
    const spec = json[section]?.[name];
    if (typeof spec === 'string') {
      return spec;
    }
  }
  return undefined;
}

function addDevDependency(json: PackageJson, name: string, spec: string) {
  const devDependencies = { ...json.devDependencies, [name]: spec };
  json.devDependencies = Object.fromEntries(
    Object.keys(devDependencies)
      .sort()
      .map((key) => [key, devDependencies[key]])
  );
}

function isTypeScript6Package(spec: string): boolean {
  return spec.startsWith('npm:@typescript/typescript6@');
}

function isTypeScript7Alias(spec: string | null): boolean {
  const range = spec && typeScriptAliasRange(spec);
  const valid = range ? validRange(range) : null;
  return !!valid && (minVersion(valid)?.major ?? 0) >= 7;
}

function typeScriptAliasRange(spec: string): string | undefined {
  return spec.match(/^npm:typescript@(.+)$/)?.[1];
}

/** Whether every version the TypeScript 7 alias can install satisfies `peer`. */
function acceptsTypeScript7(peer: unknown): boolean {
  if (typeof peer !== 'string') {
    return false;
  }
  const spec = peer.startsWith('npm:') ? typeScriptAliasRange(peer) : peer;
  const range = spec === undefined ? null : validRange(spec);
  return !!range && subset(TYPESCRIPT_7_RANGE, range);
}

function isWithin(
  spec: string,
  compare: typeof subset | typeof intersects
): boolean {
  const range = validRange(spec);
  return (
    !!range && compare(range, TYPESCRIPT_6_RANGE, { includePrerelease: true })
  );
}

function failsInstallOnUnmetPeers(
  tree: Tree,
  packageManager: ReturnType<typeof detectPackageManager>
): boolean {
  if (packageManager === 'npm') {
    return true;
  }
  if (packageManager !== 'pnpm') {
    return false;
  }
  const npmrc = tree.read('.npmrc', 'utf-8');
  return (
    readPnpmWorkspace(tree)?.strictPeerDependencies === true ||
    /^strict-peer-dependencies\s*=\s*true\s*$/m.test(npmrc ?? '')
  );
}

/**
 * Direct dependencies whose installed package declares a peer dependency on
 * the TypeScript 7 alias that the version the migration installs may not satisfy.
 */
function findTypeScript7PeerDependents(
  tree: Tree,
  manifests: Array<{ path: string; json: PackageJson }>
): string[] {
  const dependents = new Set<string>();
  for (const { path, json } of manifests) {
    for (const section of DEPENDENCY_SECTIONS) {
      for (const name of Object.keys(json[section] ?? {})) {
        const peer = findInstalledPackageJson(tree, dirname(path), name)
          ?.peerDependencies?.[TYPESCRIPT_7_NAME];
        if (peer !== undefined && !acceptsTypeScript7(peer)) {
          dependents.add(name);
        }
      }
    }
  }
  return [...dependents].sort();
}

function findInstalledPackageJson(
  tree: Tree,
  fromDirectory: string,
  name: string
): PackageJson | null {
  let directory = fromDirectory;
  while (true) {
    const path = join(directory, 'node_modules', name, 'package.json');
    if (tree.exists(path)) {
      return tryReadJson(tree, path);
    }
    if (directory === '.') {
      return null;
    }
    directory = dirname(directory);
  }
}

function hasPnpmWorkspaceTypeScriptOverride(tree: Tree): boolean {
  return Object.entries(readPnpmWorkspace(tree)?.overrides ?? {}).some(
    ([key, spec]) =>
      isTypeScriptOverrideKey(key) &&
      typeof spec === 'string' &&
      isWithin(spec, intersects)
  );
}

function readPnpmWorkspace(tree: Tree): {
  overrides?: Record<string, unknown>;
  strictPeerDependencies?: unknown;
} | null {
  const content = tree.read('pnpm-workspace.yaml', 'utf-8');
  if (!content) {
    return null;
  }
  try {
    const { load } = require('@zkochan/js-yaml');
    return load(content) ?? null;
  } catch {
    return null;
  }
}

function isTypeScriptOverrideKey(key: string): boolean {
  return key === 'typescript' || key.startsWith('typescript@');
}

function tryReadJson(tree: Tree, path: string): PackageJson | null {
  try {
    return readJson<PackageJson>(tree, path);
  } catch {
    return null;
  }
}
