import {
  exec,
  execFile,
  execFileSync,
  execSync,
  type ExecSyncOptionsWithStringEncoding,
} from 'child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { gte, lt, parse, satisfies, valid } from 'semver';
import { dirSync } from 'tmp';
import { promisify } from 'util';
import type { Pair, ParsedNode, YAMLSeq as YAMLSeqType } from 'yaml';
import { readNxJson } from '../config/configuration';
import { readPackageJson } from '../project-graph/file-utils';
import {
  fileExists,
  readFileIfExisting,
  readJsonFile,
  readYamlFile,
  writeJsonFile,
} from './fileutils';
import { getNxInstallationPath } from './installation-directory';
import { logger } from './logger';
import { homeDirIsDistinctFromSharedTmp, NX_HOME_TMP_DIR } from './nx-tmp-dir';
import {
  canonicalDir,
  describeRefusal,
  ensureOwnedPrivateDir,
  isOwnedRealDirectory,
} from './owned-private-dir';
import type { PackageJson } from './package-json';
// Type-only so it stays erased: a value import would defeat the deferred
// require in createRegistrySpawnContext.
import type { NpmConfigEnv } from './registry-config';
import { redactUrlCredentials } from './redact-url-credentials';
import { quoteShellArg } from './shell-quoting';
import { workspaceRoot } from './workspace-root';
import { hostValueFor, PACKAGE_MANAGER_ENV } from './host-value';

const execAsync = promisify(exec);

// Loaded on use: every nx process imports this file and few of them parse yaml.
function loadYaml(): typeof import('yaml') {
  return require('yaml');
}
const execFileAsync = promisify(execFile);

/**
 * Shell-less spawn for the registry-bridged fetches: `exec` goes through
 * /bin/sh, which is dash on Debian-family systems, and dash drops environment
 * names that are not valid shell identifiers, i.e. every `//...:_authToken`
 * credential and `@scope:registry` entry the overlay carries. Windows stays on
 * `exec`, with every argument quoted, because Node refuses to execFile the
 * package manager's `.cmd` shim without a shell.
 *
 * That quoting is the whole defence on Windows, so it goes through
 * quoteShellArg, which throws on the one argument it cannot make safe.
 */
function execPackageManagerAsync(
  pm: string,
  args: string[],
  options: { cwd: string; windowsHide: boolean; env: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    return execAsync([pm, ...args].map(quoteShellArg).join(' '), options);
  }
  return execFileAsync(pm, args, options);
}

/** Same split, and the same quoting, for a blocking caller. */
function execPackageManagerSync(
  pm: string,
  args: string[],
  options: ExecSyncOptionsWithStringEncoding
): string {
  if (process.platform === 'win32') {
    return execSync([pm, ...args].map(quoteShellArg).join(' '), options);
  }
  return execFileSync(pm, args, options);
}

// The `@` keeps a scoped name from reading as an option, so its parts may start with `-` or `_`.
const PACKAGE_NAME =
  /^(?:@[a-z0-9~_-][a-z0-9-._~]*\/[a-z0-9~_-]|[a-z0-9~])[a-z0-9-._~]*$/i;

/**
 * Package managers read an argument starting with `-` as an option, and a
 * path, URL or git remote wherever a name goes. `nx migrate` passes names
 * read from fetched migration metadata, so only a registry-shaped name may
 * reach a package manager command line.
 */
export function assertValidPackageName(packageName: string): void {
  if (!PACKAGE_NAME.test(packageName)) {
    throw new Error(
      `Invalid package name: "${packageName}". Expected an npm package name such as "my-package" or "@scope/my-package".`
    );
  }
}

export type PackageManager = 'yarn' | 'pnpm' | 'npm' | 'bun';

export interface PackageManagerCommands {
  preInstall?: string;
  install: string;
  ciInstall: string;
  updateLockFile: string;
  add: string;
  addDev: string;
  rm: string;
  exec: string;
  dlx: string;
  list: string;
  why: string;
  run: (script: string, args?: string) => string;
  // Make this required once bun adds programatically support for reading config https://github.com/oven-sh/bun/issues/7140
  getRegistryUrl?: string;
  /**
   * @deprecated Use `publishArgv` instead, which needs no shell off Windows.
   * This will be removed in Nx 25.
   */
  publish: (
    packageRoot: string,
    registry: string | undefined,
    registryConfigKey: string,
    tag: string
  ) => string;
  publishArgv: (
    packageRoot: string,
    registry: string | undefined,
    registryConfigKey: string,
    tag: string
  ) => { command: string; args: string[] };
  // yarn berry doesn't support ignoring scripts via flag
  ignoreScriptsFlag?: string;
}

/**
 * Detects the package manager from the CLI override or directory lockfiles.
 * Project directories in the current workspace can fall back to its root lockfile.
 */
export function detectPackageManager(
  dir: string = workspaceRoot
): PackageManager {
  const nxJson = readNxJson();
  if (nxJson.cli?.packageManager) {
    return nxJson.cli.packageManager;
  }

  const dirsToCheck = isCurrentWorkspaceSubdirectory(dir)
    ? [dir, workspaceRoot]
    : [dir];
  for (const directory of dirsToCheck) {
    if (
      existsSync(join(directory, 'bun.lockb')) ||
      existsSync(join(directory, 'bun.lock'))
    ) {
      return 'bun';
    }
    if (existsSync(join(directory, 'yarn.lock'))) {
      return 'yarn';
    }
    if (existsSync(join(directory, 'pnpm-lock.yaml'))) {
      return 'pnpm';
    }
    if (existsSync(join(directory, 'package-lock.json'))) {
      return 'npm';
    }
  }

  return detectInvokedPackageManager();
}

function isCurrentWorkspaceSubdirectory(dir: string): boolean {
  let directory = resolve(dir);
  const relativePath = relative(workspaceRoot, directory);
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return false;
  }

  while (relative(workspaceRoot, directory) !== '') {
    if (
      ['nx.json', 'nx', 'nx.bat'].some((file) =>
        fileExists(join(directory, file))
      )
    ) {
      return false;
    }
    directory = dirname(directory);
  }
  return true;
}

/**
 * Detects which package manager was used to invoke the current command
 * based on the npm_config_user_agent environment variable.
 *
 * Falls back to 'npm' if detection fails.
 */
function detectInvokedPackageManager(): PackageManager {
  const userAgent = process.env.npm_config_user_agent;
  if (userAgent) {
    if (userAgent.startsWith('pnpm/')) {
      return 'pnpm';
    }
    if (userAgent.startsWith('yarn/')) {
      return 'yarn';
    }
    if (userAgent.startsWith('bun/')) {
      return 'bun';
    }
  }
  return 'npm';
}

/**
 * Returns true if the workspace is using npm workspaces, yarn workspaces, or pnpm workspaces.
 * @param packageManager The package manager to use. If not provided, it will be detected based on the lock file.
 * @param root The directory the commands will be ran inside of. Defaults to the current workspace's root.
 */
export function isWorkspacesEnabled(
  packageManager: PackageManager = detectPackageManager(),
  root: string = workspaceRoot
): boolean {
  if (packageManager === 'pnpm') {
    if (!existsSync(join(root, 'pnpm-workspace.yaml'))) {
      return false;
    }

    try {
      const content = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf-8');
      const { load } = require('@zkochan/js-yaml');
      const { packages } = load(content) ?? {};
      return packages !== undefined;
    } catch {
      return false;
    }
  }

  // yarn and npm both use the same 'workspaces' property in package.json
  const packageJson: PackageJson = readPackageJson(root);
  return !!packageJson?.workspaces;
}

/**
 * The registry and tag reach `publish` from `.npmrc`, which an install script
 * can write, so every token is quoted before it becomes shell syntax.
 */
function publishCommandFromArgv({
  command,
  args,
}: ReturnType<PackageManagerCommands['publishArgv']>): string {
  return [command, ...args].map(quoteShellArg).join(' ');
}

/**
 * Returns commands for the package manager used in the workspace.
 * By default, the package manager is derived based on the lock file,
 * but it can also be passed in explicitly.
 *
 * Example:
 *
 * ```javascript
 * execSync(`${getPackageManagerCommand().addDev} my-dev-package`);
 * ```
 *
 * @param packageManager The package manager to use. If not provided, it will be detected based on the lock file.
 * @param root The directory the commands will be ran inside of. Defaults to the current workspace's root.
 */
export function getPackageManagerCommand(
  packageManager: PackageManager = detectPackageManager(),
  root: string = workspaceRoot
): PackageManagerCommands {
  const commands: { [pm in PackageManager]: () => PackageManagerCommands } = {
    yarn: () => {
      let yarnVersion: string, useBerry: boolean;
      try {
        yarnVersion = getPackageManagerVersion('yarn', root);
        useBerry = gte(yarnVersion, '2.0.0');
      } catch {
        yarnVersion = 'latest';
        useBerry = true;
      }

      const publishArgv: PackageManagerCommands['publishArgv'] = (
        packageRoot,
        registry,
        registryConfigKey,
        tag
      ) => ({
        command: 'npm',
        args: [
          'publish',
          packageRoot,
          '--json',
          ...(registry ? [`--${registryConfigKey}=${registry}`] : []),
          `--tag=${tag}`,
        ],
      });

      // new versions of yarn only support ignoring scripts via .yarnrc.yml
      return {
        preInstall: `yarn set version ${yarnVersion}`,
        install: 'yarn',
        ciInstall: useBerry
          ? 'yarn install --immutable'
          : 'yarn install --frozen-lockfile',
        updateLockFile: useBerry
          ? 'yarn install --mode update-lockfile'
          : 'yarn install',
        add: useBerry ? 'yarn add' : 'yarn add -W',
        addDev: useBerry ? 'yarn add -D' : 'yarn add -D -W',
        rm: 'yarn remove',
        exec: 'yarn',
        dlx: useBerry ? 'yarn dlx' : 'npx',
        run: (script: string, args?: string) =>
          `yarn ${script}${args ? ` ${args}` : ''}`,
        list: useBerry ? 'yarn info --name-only' : 'yarn list',
        why: 'yarn why',
        getRegistryUrl: useBerry
          ? 'yarn config get npmRegistryServer'
          : 'yarn config get registry',
        publish: (...args) => publishCommandFromArgv(publishArgv(...args)),
        publishArgv,
        ignoreScriptsFlag: useBerry ? undefined : `--ignore-scripts`,
      };
    },
    pnpm: () => {
      let modernPnpm: boolean,
        includeDoubleDashBeforeArgs: boolean,
        configForm: boolean,
        scopedForm: boolean;
      try {
        const pnpmVersion = getPackageManagerVersion('pnpm', root);
        modernPnpm = gte(pnpmVersion, '6.13.0');
        includeDoubleDashBeforeArgs = lt(pnpmVersion, '7.0.0');
        configForm = gte(pnpmVersion, '11.0.0');
        // Support for --@scope:registry was added in pnpm v10.5.0 and
        // backported to v9.15.7. Starting with pnpm 11, the equivalent
        // option is --config.@scope:registry.
        scopedForm = satisfies(
          pnpmVersion,
          '>=9.15.7 <10.0.0 || >=10.5.0 <11.0.0'
        );
      } catch {
        modernPnpm = true;
        includeDoubleDashBeforeArgs = true;
        configForm = false;
        scopedForm = false;
      }

      const isPnpmWorkspace = existsSync(join(root, 'pnpm-workspace.yaml'));

      const publishArgv: PackageManagerCommands['publishArgv'] = (
        packageRoot,
        registry,
        registryConfigKey,
        tag
      ) => ({
        command: 'pnpm',
        args: [
          'publish',
          packageRoot,
          '--json',
          ...(registry
            ? [
                `--${
                  configForm
                    ? `config.${registryConfigKey}`
                    : scopedForm
                      ? registryConfigKey
                      : 'registry'
                }=${registry}`,
              ]
            : []),
          `--tag=${tag}`,
          '--no-git-checks',
        ],
      });

      return {
        install: 'pnpm install --no-frozen-lockfile', // explicitly disable in case of CI
        ciInstall: 'pnpm install --frozen-lockfile',
        updateLockFile: 'pnpm install --lockfile-only',
        add: isPnpmWorkspace
          ? 'pnpm add -w --config.frozen-lockfile=false'
          : 'pnpm add --config.frozen-lockfile=false',
        addDev: isPnpmWorkspace
          ? 'pnpm add -Dw --config.frozen-lockfile=false'
          : 'pnpm add -D --config.frozen-lockfile=false',
        rm: 'pnpm rm',
        exec: modernPnpm ? 'pnpm exec' : 'pnpx',
        dlx: modernPnpm ? 'pnpm dlx' : 'pnpx',
        run: (script: string, args?: string) =>
          `pnpm run ${script}${
            args
              ? includeDoubleDashBeforeArgs
                ? ' -- ' + args
                : ` ${args}`
              : ''
          }`,
        list: 'pnpm ls --depth 100',
        why: 'pnpm why',
        getRegistryUrl: 'pnpm config get registry',
        publish: (...args) => publishCommandFromArgv(publishArgv(...args)),
        publishArgv,
        ignoreScriptsFlag: '--ignore-scripts',
      };
    },
    npm: () => {
      const publishArgv: PackageManagerCommands['publishArgv'] = (
        packageRoot,
        registry,
        registryConfigKey,
        tag
      ) => ({
        command: 'npm',
        args: [
          'publish',
          packageRoot,
          '--json',
          ...(registry ? [`--${registryConfigKey}=${registry}`] : []),
          `--tag=${tag}`,
        ],
      });

      return {
        install: 'npm install',
        ciInstall: 'npm ci',
        updateLockFile: 'npm install --package-lock-only',
        add: 'npm install',
        addDev: 'npm install -D',
        rm: 'npm rm',
        exec: 'npx',
        dlx: 'npx',
        run: (script: string, args?: string) =>
          `npm run ${script}${args ? ' -- ' + args : ''}`,
        list: 'npm ls',
        why: 'npm explain',
        getRegistryUrl: 'npm config get registry',
        publish: (...args) => publishCommandFromArgv(publishArgv(...args)),
        publishArgv,
        ignoreScriptsFlag: '--ignore-scripts',
      };
    },
    bun: () => {
      const publishArgv: PackageManagerCommands['publishArgv'] = (
        packageRoot,
        registry,
        _registryConfigKey,
        tag
      ) => ({
        command: 'bun',
        args: [
          'publish',
          `--cwd=${packageRoot}`,
          ...(registry ? [`--registry=${registry}`] : []),
          `--tag=${tag}`,
        ],
      });

      // bun doesn't current support programmatically reading config https://github.com/oven-sh/bun/issues/7140
      return {
        install: 'bun install',
        ciInstall: 'bun install --no-cache',
        updateLockFile: 'bun install --lockfile-only',
        add: 'bun install',
        addDev: 'bun install -D',
        rm: 'bun rm',
        exec: 'bun',
        dlx: 'bunx',
        run: (script: string, args?: string) => `bun run ${script} -- ${args}`,
        list: 'bun pm ls',
        why: 'bun why',
        // Unlike npm, bun publish does not support a custom registryConfigKey option
        publish: (...args) => publishCommandFromArgv(publishArgv(...args)),
        publishArgv,
        ignoreScriptsFlag: '--ignore-scripts',
      };
    },
  };

  return commands[packageManager]();
}

/**
 * Returns the version of the package manager used in the workspace.
 * By default, the package manager is derived based on the lock file,
 * but it can also be passed in explicitly.
 */
export function getPackageManagerVersion(
  packageManager: PackageManager = detectPackageManager(),
  cwd = process.cwd()
): string {
  let version = readVersionFromPackageManagerField(packageManager, cwd);
  if (!version) {
    const fromHost = hostValueFor<{ name: string; version: string }>(
      PACKAGE_MANAGER_ENV,
      cwd
    );
    if (fromHost?.name === packageManager) {
      version = fromHost.version;
    }
  }
  if (!version) {
    try {
      const probe = getVersionProbe(packageManager, cwd);
      version = execSync(probe.command, {
        ...probe.options,
        windowsHide: true,
      }).trim();
    } catch {}
  }
  if (!version) {
    throw new Error(`Cannot determine the version of ${packageManager}.`);
  }
  return version;
}

function readVersionFromPackageManagerField(
  packageManager: PackageManager,
  cwd: string
): string | null {
  if (!existsSync(join(cwd, 'package.json'))) {
    return null;
  }
  return parseVersionFromPackageManagerField(
    packageManager,
    readJsonFile<PackageJson>(join(cwd, 'package.json'))?.packageManager
  );
}

function getVersionProbe(packageManager: PackageManager, cwd: string) {
  return {
    command:
      packageManager === 'pnpm'
        ? 'pnpm --ignore-workspace --version'
        : `${packageManager} --version`,
    options: {
      cwd,
      encoding: 'utf-8' as const,
      windowsHide: true,
      // Store discovery creates temporary workspace files even for --version.
      env:
        packageManager === 'pnpm'
          ? { ...process.env, PNPM_CONFIG_STORE_DIR: tmpdir() }
          : undefined,
    },
  };
}

export function parseVersionFromPackageManagerField(
  requestedPackageManager: string,
  packageManagerFieldValue: string | undefined
): null | string {
  if (!packageManagerFieldValue) return null;
  const [packageManagerFromPackageJson, versionFromPackageJson] =
    packageManagerFieldValue.split('@');
  if (
    versionFromPackageJson &&
    // If it's a URL, it's not a valid range by default, unless users set `COREPACK_ENABLE_UNSAFE_CUSTOM_URLS=1`.
    // In the unsafe case, there's no way to reliably pare out the version since it could be anything, e.g. http://mydomain.com/bin/yarn.js.
    // See: https://github.com/nodejs/corepack/blob/2b43f26/sources/corepackUtils.ts#L110-L112
    !URL.canParse(versionFromPackageJson) &&
    packageManagerFromPackageJson === requestedPackageManager &&
    versionFromPackageJson
  ) {
    // The range could have a validation hash attached, like "3.2.3+sha224.953c8233f7a92884eee2de69a1b92d1f2ec1655e66d08071ba9a02fa".
    // We just want to parse out the "<major>.<minor>.<patch>". Semver treats "+" as a build, which is not included in the resulting version.
    return parse(versionFromPackageJson)?.version ?? null;
  }
  return null;
}

/**
 * Checks for a project level npmrc file by crawling up the file tree until
 * hitting a package.json file, as this is how npm finds them as well.
 */
export function findFileInPackageJsonDirectory(
  file: string,
  directory: string = process.cwd()
): string | null {
  while (!existsSync(join(directory, 'package.json'))) {
    if (directory === workspaceRoot) {
      // we reached the workspace root and we didn't find a package.json file
      return null;
    }
    directory = dirname(directory);
  }
  const path = join(directory, file);
  return existsSync(path) ? path : null;
}

// Berry rejects settings it does not know, so a setting defined by a workspace
// plugin fails the install once that plugin is left behind.
const YARN_RC_YML_SETTINGS_TO_COPY = new Set([
  'cacheFolder',
  'caFilePath',
  'enableGlobalCache',
  'enableMirror',
  'enableNetwork',
  'enableOfflineMode',
  'enableProgressBars',
  'enableStrictSsl',
  'enableTelemetry',
  'globalFolder',
  'httpProxy',
  'httpRetry',
  'httpsCaFilePath',
  'httpsCertFilePath',
  'httpsKeyFilePath',
  'httpsProxy',
  'httpTimeout',
  'networkConcurrency',
  'networkSettings',
  'nodeLinker',
  'npmAlwaysAuth',
  'npmAuthIdent',
  'npmAuthToken',
  'npmMinimalAgeGate',
  'npmPreapprovedPackages',
  'npmRegistries',
  'npmRegistryServer',
  'npmScopes',
  'unsafeHttpWhitelist',
]);

const YARN_RC_YML_CERTIFICATE_PATHS = [
  'caFilePath',
  'httpsCaFilePath',
  'httpsCertFilePath',
  'httpsKeyFilePath',
];

/**
 * We copy .yarnrc.yml to the temporary directory to ensure things like the specified
 * package registry are still used. Only the settings an install needs are kept, and
 * relative certificate paths are resolved from the original directory.
 *
 * Exported for testing - not meant to be used outside of this file.
 *
 * @param contents The string contents of the .yarnrc.yml file
 * @param sourceDirectory The directory that contains the original file
 * @returns Updated string contents of the .yarnrc.yml file
 */
export function modifyYarnRcYmlToFitNewDirectory(
  contents: string,
  sourceDirectory: string
): string {
  const { parseSyml, stringifySyml } = require('./yarn-syml');
  const settings: Record<string, any> = Object.fromEntries(
    Object.entries(parseSyml(contents)).filter(([name]) =>
      YARN_RC_YML_SETTINGS_TO_COPY.has(name)
    )
  );

  for (const scope of [
    settings,
    ...Object.values<any>(settings.networkSettings ?? {}),
  ]) {
    for (const name of YARN_RC_YML_CERTIFICATE_PATHS) {
      const path = scope?.[name];
      // Yarn expands `${VAR}` itself, and the result may be absolute.
      if (typeof path === 'string' && !path.startsWith('${')) {
        scope[name] = resolve(sourceDirectory, path);
      }
    }
  }
  return stringifySyml(settings);
}

/**
 * We copy .yarnrc to the temporary directory to ensure things like the specified
 * package registry are still used. However, there are a few relative paths that can
 * cause issues, so we modify them to fit the new directory.
 *
 * Exported for testing - not meant to be used outside of this file.
 *
 * @param contents The string contents of the yarnrc.yml file
 * @returns Updated string contents of the yarnrc.yml file
 */
export function modifyYarnRcToFitNewDirectory(contents: string): string {
  const lines = contents.split('\n');
  const yarnPathIndex = lines.findIndex((line) => line.startsWith('yarn-path'));
  if (yarnPathIndex !== -1) {
    lines.splice(yarnPathIndex, 1);
  }
  return lines.join('\n');
}

/**
 * We copy pnpm-workspace.yaml to the temporary directory so the workspace's
 * registry, auth and release-age settings still apply, and so `pnpm add -w`
 * recognizes the directory as a workspace root. `patchedDependencies` (relative
 * patch paths) only resolves in the real workspace, so it is dropped. The
 * `packages` field is always set to a self-reference (`['.']`) - the temp dir is
 * a single-package workspace - whether or not the source had one, since pnpm
 * <10.5 (and corepack's bundled default pnpm) reject a workspace manifest whose
 * `packages` field is missing or empty.
 *
 * Exported for testing - not meant to be used outside of this file.
 *
 * @param contents The string contents of the pnpm-workspace.yaml file
 * @returns Updated string contents of the pnpm-workspace.yaml file
 */
export function modifyPnpmWorkspaceYamlToFitNewDirectory(
  contents: string
): string {
  const doc = loadYaml().parseDocument(contents);
  // Set unconditionally so an empty/comments-only source (null doc.contents)
  // still gets a packages field; doc.set creates the root map.
  doc.set('packages', ['.']);
  // Relative patch paths don't resolve in the temp dir.
  doc.delete('patchedDependencies');
  // link:/file: overrides (e.g. written by `pnpm link`) point at paths that
  // don't exist in the temp dir, and an override would hijack an exact-version
  // add (`pnpm add pkg@x.y.z` would install the linked dir instead).
  const overrides = doc.toJS()?.overrides;
  if (overrides && typeof overrides === 'object') {
    for (const [name, spec] of Object.entries(overrides)) {
      if (typeof spec === 'string' && /^(link|file):/.test(spec)) {
        doc.deleteIn(['overrides', name]);
      }
    }
    if (Object.keys(doc.toJS()?.overrides ?? {}).length === 0) {
      doc.delete('overrides');
    }
  }
  return doc.toString();
}

export function copyPackageManagerConfigurationFiles(
  root: string,
  destination: string
) {
  for (const packageManagerConfigFile of [
    '.npmrc',
    '.yarnrc',
    '.yarnrc.yml',
    'bunfig.toml',
    'pnpm-workspace.yaml',
  ]) {
    // f is an absolute path, including the {workspaceRoot}.
    const f = findFileInPackageJsonDirectory(packageManagerConfigFile, root);
    if (f) {
      // Destination should be the same relative path from the {workspaceRoot},
      // but now relative to the destination. `relative` makes `{workspaceRoot}/some/path`
      // look like `./some/path`, and joining that gets us `{destination}/some/path
      const destinationPath = join(destination, relative(root, f));
      switch (packageManagerConfigFile) {
        case '.npmrc': {
          copyFileSync(f, destinationPath);
          break;
        }
        case '.yarnrc': {
          const updated = modifyYarnRcToFitNewDirectory(readFileIfExisting(f));
          writeFileSync(destinationPath, updated);
          break;
        }
        case '.yarnrc.yml': {
          const updated = modifyYarnRcYmlToFitNewDirectory(
            readFileIfExisting(f),
            dirname(f)
          );
          writeFileSync(destinationPath, updated);
          break;
        }
        case 'bunfig.toml': {
          copyFileSync(f, destinationPath);
          break;
        }
        case 'pnpm-workspace.yaml': {
          const updated = modifyPnpmWorkspaceYamlToFitNewDirectory(
            readFileIfExisting(f)
          );
          writeFileSync(destinationPath, updated);
          break;
        }
      }
    }
  }
}

/**
 * A non-JS workspace has no root package.json and keeps its package manager
 * files under the Nx installation directory instead.
 */
export function getPackageManagerConfigRoot(
  root: string = workspaceRoot
): string {
  if (existsSync(join(root, 'package.json'))) {
    return root;
  }
  const installationPath = getNxInstallationPath(root);
  // The installation directory can be missing or not a directory, and spawning
  // with such a cwd fails outright (ENOENT/ENOTDIR).
  try {
    return statSync(installationPath).isDirectory() ? installationPath : root;
  } catch (e) {
    logger.verbose(
      `Failed to stat the Nx installation directory at "${installationPath}".`,
      e
    );
    return root;
  }
}

/**
 * Creates an empty owner-only directory for a throwaway package install.
 *
 * Package managers and Node read config and modules from every ancestor of
 * the install, so it lives under `~/.nx/tmp`, else under the OS temp dir, and
 * only where that root and all of its ancestors are closed to other users.
 * Throws when neither root qualifies or can be written. The OS does not reap
 * it, so it is removed when the process exits.
 */
export function createTempInstallDirectory(): string {
  const dir = createInPrivateInstallRoot();
  if (tempInstallDirectories.size === 0) {
    process.once('exit', removeTempInstallDirectories);
  }
  tempInstallDirectories.add(dir);
  return dir;
}

/**
 * Removes this user's throwaway install dirs under `~/.nx/tmp` and the temp
 * dir fallback that are more than a day old. Best effort; creates nothing.
 */
export function removeStaleTempInstallDirectories(): void {
  if (NX_HOME_TMP_DIR && homeDirIsDistinctFromSharedTmp()) {
    const root = join(NX_HOME_TMP_DIR, 'tmp');
    if (isOwnedRealDirectory(NX_HOME_TMP_DIR) && isOwnedRealDirectory(root)) {
      removeStaleInstallDirectories(root);
    }
  }
  const fallbackRoot = join(tmpdir(), TMPDIR_INSTALL_ROOT);
  if (!privateTreeRefusal(tmpdir()) && isOwnedRealDirectory(fallbackRoot)) {
    removeStaleInstallDirectories(fallbackRoot);
  }
}

const tempInstallDirectories = new Set<string>();

function removeTempInstallDirectories() {
  for (const dir of tempInstallDirectories) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

const STALE_INSTALL_DIRECTORY_MS = 24 * 60 * 60 * 1000;

/**
 * Removes install dirs left behind by processes that never reached their exit
 * handler. A day outlasts any realistic install or `nx migrate` run, so a
 * concurrent process's install survives.
 */
function removeStaleInstallDirectories(root: string) {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_INSTALL_DIRECTORY_MS;
  for (const entry of entries) {
    const path = join(root, entry);
    try {
      const stats = lstatSync(path);
      if (
        stats.isDirectory() &&
        stats.mtimeMs < cutoff &&
        (typeof process.getuid !== 'function' || stats.uid === process.getuid())
      ) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch {}
  }
}

const TMPDIR_INSTALL_ROOT = 'nx-installs';

/**
 * An existing `~/.nx/tmp` can still refuse writes, for example under an agent
 * sandbox, so a failed create there moves on to the OS temp dir.
 */
function createInPrivateInstallRoot(): string {
  let homeRefusal = homeInstallRootRefusal();
  if (!homeRefusal) {
    if (!NX_HOME_TMP_DIR) {
      throw new Error('Expected a home temp directory after it passed checks.');
    }
    const root = join(NX_HOME_TMP_DIR, 'tmp');
    try {
      return createInstallDirectory(root);
    } catch (e: any) {
      homeRefusal = `${root} is not writable${e?.code ? ` (${e.code})` : ''}`;
    }
  }
  const tmp = tmpdir();
  const fallbackRoot = join(tmp, TMPDIR_INSTALL_ROOT);
  let tmpRefusal = privateTreeRefusal(tmp);
  if (!tmpRefusal) {
    const result = ensureOwnedPrivateDir(fallbackRoot);
    if (result.status === 'ok') {
      return createInstallDirectory(fallbackRoot);
    }
    tmpRefusal = describeRefusal(result.refusal);
  }
  if (process.env.NX_ALLOW_INSECURE_DIRECTORIES === 'true') {
    console.warn(
      `NX_ALLOW_INSECURE_DIRECTORIES is set, so Nx is installing packages in ${tmp} although ${tmpRefusal}.`
    );
    return dirSync({ tmpdir: tmp, prefix: 'nx-install-' }).name;
  }
  throw new PrivateInstallRootError(homeRefusal, tmpRefusal);
}

function createInstallDirectory(root: string): string {
  removeStaleInstallDirectories(root);
  return dirSync({ tmpdir: root }).name;
}

function homeInstallRootRefusal(): string | undefined {
  if (!NX_HOME_TMP_DIR || !homeDirIsDistinctFromSharedTmp()) {
    return 'there is no home directory separate from the shared temp directory';
  }
  for (const dir of [NX_HOME_TMP_DIR, join(NX_HOME_TMP_DIR, 'tmp')]) {
    const result = ensureOwnedPrivateDir(dir);
    if (result.status === 'refused') {
      return describeRefusal(result.refusal);
    }
  }
  return privateTreeRefusal(join(NX_HOME_TMP_DIR, 'tmp'));
}

/**
 * Why `dir` or one of its ancestors could be written by another user, if it
 * could. Each must be a directory owned by us or root without group or other
 * write, sticky or not, and `dir` itself must be ours and not a symlink. Both
 * the path as written and its canonical form are checked, so a symlinked
 * ancestor and the directory it leads to must each qualify.
 */
function privateTreeRefusal(dir: string): string | undefined {
  if (typeof process.getuid !== 'function') {
    return isOwnedRealDirectory(dir)
      ? undefined
      : `${dir} is not a real directory`;
  }
  const uid = process.getuid();
  for (const leaf of [resolve(dir), canonicalDir(dir)]) {
    for (let p = leaf; ; p = dirname(p)) {
      const refusal = privatePathRefusal(p, p === leaf, uid);
      if (refusal) {
        return refusal;
      }
      if (dirname(p) === p) {
        break;
      }
    }
  }
  return undefined;
}

function privatePathRefusal(
  path: string,
  isLeaf: boolean,
  uid: number
): string | undefined {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (e: any) {
    return `${path} could not be inspected${e?.code ? ` (${e.code})` : ''}`;
  }
  const trustedOwner = stats.uid === uid || (!isLeaf && stats.uid === 0);
  if (stats.isSymbolicLink() && !isLeaf) {
    return trustedOwner ? undefined : `${path} is owned by uid ${stats.uid}`;
  }
  if (!stats.isDirectory()) {
    return stats.isSymbolicLink()
      ? `${path} is a symlink, not a real directory`
      : `${path} is not a directory`;
  }
  if (stats.mode & 0o022) {
    const mode = (stats.mode & 0o7777).toString(8).padStart(4, '0');
    return `${path} is writable by other users (mode ${mode})`;
  }
  return trustedOwner ? undefined : `${path} is owned by uid ${stats.uid}`;
}

class PrivateInstallRootError extends Error {
  constructor(homeRefusal: string, tmpRefusal: string) {
    super(
      'Nx cannot install packages because it found no directory closed to other users to install into.\n' +
        `  ~/.nx/tmp: ${homeRefusal}.\n` +
        `  The OS temp directory: ${tmpRefusal}.\n` +
        'Package managers and Node read config and modules from every parent of the install directory, so Nx will not install where another user could write to it or to any of its parents.\n' +
        'Point TMPDIR at a directory only you can write to, or set NX_ALLOW_INSECURE_DIRECTORIES=true to install in the OS temp directory anyway.'
    );
    this.name = 'PrivateInstallRootError';
  }
}

/** Yarn Berry has no flag to skip scripts. Other package managers ignore these. */
export const TEMP_INSTALL_YARN_ENV = {
  YARN_ENABLE_SCRIPTS: 'false',
  // Callers read the installed package out of node_modules.
  YARN_NODE_LINKER: 'node-modules',
  // Without Corepack, classic refuses to run beside a Berry `packageManager`.
  SKIP_YARN_COREPACK_CHECK: 'true',
};

/**
 * The root's `packageManager` field, if it names the package manager in use.
 */
function readMatchingPackageManagerField(root: string): string | undefined {
  const packageJsonPath = join(root, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return undefined;
  }
  const { packageManager } = readJsonFile<PackageJson>(packageJsonPath);
  return packageManager?.startsWith(`${detectPackageManager()}@`)
    ? packageManager
    : undefined;
}

/**
 * Creates a temporary directory where you can run package manager commands safely.
 *
 * For cases where you'd want to install packages that require an `.npmrc` set up,
 * this function looks up for the nearest `.npmrc` (if exists) and copies it over to the
 * temp directory.
 *
 * @param skipCopy - If true, skips copying package manager configuration files and the `packageManager` field to the temporary directory.
 *                   This is useful when creating a workspace from scratch (e.g., in create-nx-workspace)
 *                   where no existing configuration files are available to copy.
 */
export function createTempNpmDirectory(skipCopy = false) {
  const dir = createTempInstallDirectory();

  const configRoot = skipCopy ? undefined : getPackageManagerConfigRoot();
  // Corepack picks the version from the nearest package.json, so without the
  // field it runs its own default instead of the workspace's version.
  const packageManager =
    configRoot && readMatchingPackageManagerField(configRoot);

  // A package.json is needed for pnpm pack and for .npmrc to resolve
  writeJsonFile(
    `${dir}/package.json`,
    packageManager ? { packageManager } : {}
  );
  if (packageManager?.startsWith('yarn@')) {
    // Berry otherwise takes a package.json in a parent directory as the project.
    writeFileSync(join(dir, 'yarn.lock'), '');
  }
  if (configRoot) {
    copyPackageManagerConfigurationFiles(configRoot, dir);
  }
  // Classic ignores YARN_ENABLE_SCRIPTS, and it can still run here when the
  // workspace is on Berry. Berry does not read this file.
  appendFileSync(join(dir, '.yarnrc'), '\nignore-scripts true\n');

  const cleanup = async () => {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // The exit handler retries the removal.
    }
  };

  return { dir, cleanup };
}

export class InvalidResolvedVersionError extends Error {
  constructor(packageName: string, version: unknown) {
    super(
      `${packageName} reports "${version}" as its version, which is not a valid version.`
    );
    this.name = 'InvalidResolvedVersionError';
  }
}

// A manifest's `version` is publisher-written and need not match the key it is
// listed under. Callers reuse it after `<package>@`, where a non-version is a
// spec of its own (git URL, tarball, path).
function assertResolvedVersion(packageName: string, version: string): string {
  if (!valid(version)) {
    throw new InvalidResolvedVersionError(packageName, version);
  }
  return version;
}

/**
 * Returns the resolved version for a given package and version tag using the
 * NPM registry (when using Yarn it will fall back to NPM to fetch the info).
 */
export async function resolvePackageVersionUsingRegistry(
  packageName: string,
  version: string
): Promise<string> {
  try {
    const { resolveCatalogReferenceIfNeeded } =
      require('./catalog') as typeof import('./catalog');
    const resolvedVersion = resolveCatalogReferenceIfNeeded(
      packageName,
      version
    );

    const result = await packageRegistryView(packageName, resolvedVersion, [
      'version',
    ]);

    if (!result) {
      throw new Error(
        `Unable to resolve version ${packageName}@${resolvedVersion}.`
      );
    }

    const lines = result.split('\n');
    if (lines.length === 1) {
      return assertResolvedVersion(packageName, lines[0]);
    }

    /**
     * The output contains multiple lines ordered by release date, so the last
     * version might not be the last one in the list. We need to sort it. Each
     * line looks like:
     *
     * <package>@<version> '<version>'
     */
    const latestLine = lines
      .map((line) => line.split(' ')[1])
      .sort()
      .pop();
    if (latestLine === undefined) {
      throw new Error(`Unable to resolve version ${packageName}@${version}.`);
    }

    return assertResolvedVersion(packageName, latestLine.replace(/'/g, ''));
  } catch (e) {
    if (e instanceof InvalidResolvedVersionError) {
      throw e;
    }
    // npm masks a URL credential only in the password position, so a bare token
    // in the registry URL survives into the error kept as the cause.
    throw new Error(`Unable to resolve version ${packageName}@${version}.`, {
      cause: redactErrorCause(e),
    });
  }
}

function redactErrorCause(error: unknown): unknown {
  if (error && typeof error === 'object') {
    const e = error as Record<string, unknown>;
    // An exec error carries the command and both output streams as fields.
    for (const field of ['message', 'stack', 'stderr', 'stdout', 'cmd']) {
      if (typeof e[field] === 'string') {
        e[field] = redactUrlCredentials(e[field] as string);
      }
    }
  }
  return error;
}

/**
 * Return the resolved version for a given package and version tag using by
 * installing it in a temporary directory and fetching the version from the
 * package.json.
 */
export async function resolvePackageVersionUsingInstallation(
  packageName: string,
  version: string
): Promise<string> {
  assertValidPackageName(packageName);
  const { dir, cleanup } = createTempNpmDirectory();

  try {
    const { resolveCatalogReferenceIfNeeded } =
      require('./catalog') as typeof import('./catalog');
    const resolvedVersion = resolveCatalogReferenceIfNeeded(
      packageName,
      version
    );

    const pmc = getPackageManagerCommand();
    const addCommand = [
      pmc.add,
      quoteShellArg(`${packageName}@${resolvedVersion}`),
      pmc.ignoreScriptsFlag,
    ]
      .filter(Boolean)
      .join(' ');
    await execAsync(addCommand, {
      cwd: dir,
      windowsHide: true,
      env: { ...process.env, ...TEMP_INSTALL_YARN_ENV },
    });

    const { readModulePackageJson } =
      require('./package-json') as typeof import('./package-json');
    const { packageJson } = readModulePackageJson(packageName, [dir]);

    return assertResolvedVersion(packageName, packageJson.version);
  } finally {
    await cleanup();
  }
}

/**
 * What every registry-bound npm spawn resolves the same way: where npm runs,
 * and an environment reproducing the workspace package manager's own registry,
 * auth and TLS resolution for `pkg`. `buildEnv` adds the caller's own entries.
 */
function createRegistrySpawnContext(pkg: string): {
  workspacePm: PackageManager;
  workspacePmVersion: string | null;
  configRoot: string;
  scope: string | null;
  buildEnv: (extra: NpmConfigEnv) => NodeJS.ProcessEnv;
} {
  // Deferred so the registry resolvers load only for the commands that spawn
  // npm, not with every package-manager.ts import.
  const {
    getNpmSpawnRegistryEnv,
    getPackageScope,
    ignoresNpmConfigEnv,
    mergeNpmConfigEnv,
  } = require('./registry-config') as typeof import('./registry-config');
  const workspacePm = detectPackageManager();
  const configRoot = getPackageManagerConfigRoot();
  const workspacePmVersion = getPackageManagerVersionSafe(
    workspacePm,
    configRoot
  );
  return {
    workspacePm,
    workspacePmVersion,
    configRoot,
    scope: getPackageScope(pkg),
    buildEnv: (extra) =>
      mergeNpmConfigEnv(
        process.env,
        {
          ...getNpmSpawnRegistryEnv(
            pkg,
            configRoot,
            workspacePm,
            workspacePmVersion
          ),
          ...extra,
        },
        ignoresNpmConfigEnv(workspacePm, workspacePmVersion)
      ),
  };
}

/**
 * The registry the fetch for `pkg` went to, with its userinfo masked because a
 * registry URL can carry a bare token. The lookup is spawned the way
 * `packageRegistryView` spawns the fetch this describes (same manager, same
 * environment), so a registry the package manager keeps outside the .npmrc
 * chain and a scope resolved for itself both land on the value that fetch used.
 * Null where the manager yields no usable registry URL; throws where it cannot be run.
 */
export function getWorkspaceRegistryUrlForDisplay(pkg: string): string | null {
  const { workspacePm, workspacePmVersion, configRoot, scope, buildEnv } =
    createRegistrySpawnContext(pkg);
  const { pm, env, usesNativePnpm } = resolveRegistrySpawnTarget(
    workspacePm,
    workspacePmVersion,
    buildEnv
  );
  // Ask for the package scope first. Native pnpm can keep the workspace
  // `registries.default` separate from the flat `registry`, so it is queried
  // in between.
  const keys = scope ? [`${scope}:registry`] : [];
  if (usesNativePnpm) {
    keys.push('registries.default');
  }
  keys.push('registry');
  for (const key of keys) {
    const value = execPackageManagerSync(pm, ['config', 'get', key], {
      cwd: configRoot,
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf-8',
      // The downgraded pin warns on stderr, which is noise on a path that only
      // decorates an error message.
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    }).trim();
    if (!value || value === 'undefined' || value === 'null') {
      continue;
    }
    // A present but unusable answer (a `registries:` map with a non-string
    // default serializes as JSON; a non-HTTP(S) scheme) also aborted the fetch
    // this describes, so a key below it was never contacted either.
    if (!URL.canParse(value)) {
      return null;
    }
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    if (!url.username && !url.password) {
      return value;
    }
    url.username = '***';
    url.password = '';
    return url.href;
  }
  return null;
}

/**
 * Which manager answers a registry read for this workspace, and the environment
 * it reads under. pnpm 11 reimplemented `view` natively, resolving registry and
 * credentials (tokenHelper included) itself, so it runs on the untouched
 * environment; pnpm 10 passed `view` through to the npm CLI, which needs the
 * overlay. Shared so a lookup describing a fetch cannot resolve against a
 * different environment than the fetch used.
 */
function resolveRegistrySpawnTarget(
  workspacePm: PackageManager,
  workspacePmVersion: string | null,
  buildEnv: (extra: NpmConfigEnv) => NodeJS.ProcessEnv,
  options?: { forceNpm?: boolean }
): { pm: PackageManager; env: NodeJS.ProcessEnv; usesNativePnpm: boolean } {
  let pm = workspacePm;
  if (options?.forceNpm || pm === 'yarn' || pm === 'bun') {
    /**
     * yarn has `yarn info` but it behaves differently than (p)npm,
     * which makes it's usage unreliable
     *
     * @see https://github.com/nrwl/nx/pull/9667#discussion_r842553994
     *
     * Bun has a pm ls function but it only relates to its lockfile
     * and acts differently from all other package managers
     * from Jarred: "it probably would be bun pm view <package-name>"
     */
    pm = 'npm';
  }
  if (pm === 'pnpm' && (parse(workspacePmVersion)?.major ?? 0) >= 11) {
    return { pm, env: process.env, usesNativePnpm: true };
  }
  // npm_config_force downgrades npm's `devEngines.packageManager` enforcement,
  // which otherwise aborts even a read-only lookup when the pin sets
  // `onFail: error`. Only set for npm so a pnpm spawn is untouched.
  return {
    pm,
    env: buildEnv(pm === 'npm' ? { npm_config_force: 'true' } : {}),
    usesNativePnpm: false,
  };
}

export async function packageRegistryView(
  pkg: string,
  version: string,
  args: string[],
  // `forceNpm` runs the view through npm even in a pnpm workspace: npm projects
  // a field across every matched version, whereas `pnpm view <pkg>@<range>`
  // collapses to the single highest match (breaks per-version field queries).
  options?: { forceNpm?: boolean }
): Promise<string> {
  assertValidPackageName(pkg);
  const { workspacePm, workspacePmVersion, configRoot, buildEnv } =
    createRegistrySpawnContext(pkg);
  const { pm, env } = resolveRegistrySpawnTarget(
    workspacePm,
    workspacePmVersion,
    buildEnv,
    options
  );

  // An empty version means we want the full packument; omit the trailing `@`.
  const spec = version ? `${pkg}@${version}` : pkg;
  try {
    const { stdout } = await execPackageManagerAsync(
      pm,
      ['view', spec, ...args],
      {
        windowsHide: true,
        cwd: configRoot,
        env,
      }
    );
    return stdout.toString().trim();
  } catch (e) {
    throw redactErrorCause(e);
  }
}

/**
 * Parses `npm view --json` output. npm 12 wraps the result in an array even
 * when a single version matches; npm <= 11 and pnpm print the bare value. A
 * multi-version match (range spec) stays an array.
 */
export function parseRegistryViewJson<T = unknown>(raw: string): T {
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
}

/**
 * Only `npm pack` supports downloading a tarball of a specified remote
 * package. `yarn` packs the active workspace, `pnpm pack` only packs
 * the local project, and `bun` doesn't support pack.
 *
 * @param packDestination Directory passed to npm's `--pack-destination`, where
 * the `.tgz` is written.
 * @see https://github.com/nrwl/nx/pull/9667#discussion_r842553994
 */
export async function packageRegistryPack(
  packDestination: string,
  pkg: string,
  version: string,
  options?: {
    // Only pass when `version` is exact, was already resolved through the
    // workspace package manager's min-release-age policy, AND that package
    // manager is not npm: npm's own gate is then foreign config (no
    // exclusions) that would wrongly re-judge the vetted version. In an npm
    // workspace the gate IS the workspace policy — leave it enforcing.
    bypassMinReleaseAge?: boolean;
  }
): Promise<{ tarballPath: string }> {
  assertValidPackageName(pkg);
  const pm = 'npm';

  const { configRoot, buildEnv } = createRegistrySpawnContext(pkg);
  // Run from the config root, not the temp dir, so npm reads the workspace
  // .npmrc natively; --pack-destination still writes the tarball to the temp
  // dir. npm prints the tarball basename to stdout.
  try {
    const { stdout } = await execPackageManagerAsync(
      pm,
      ['pack', `${pkg}@${version}`, '--pack-destination', packDestination],
      {
        cwd: configRoot,
        windowsHide: true,
        env: buildEnv({
          // downgrade npm's devEngines.packageManager enforcement (onFail:
          // error) to a warning so pack still runs in a non-npm workspace
          npm_config_force: 'true',
          // callers only read files out of the tarball
          npm_config_ignore_scripts: 'true',
          ...(options?.bypassMinReleaseAge
            ? { npm_config_min_release_age: '0' }
            : {}),
        }),
      }
    );
    const tarballPath = stdout.trim();
    return { tarballPath };
  } catch (e) {
    throw redactErrorCause(e);
  }
}

// The version probe shells out when the packageManager field is absent, and
// packageRegistryView/packageRegistryPack run in tight resolution loops.
const packageManagerVersionCache = new Map<string, string | null>();
/**
 * A null version is tolerated per package manager: pnpm and yarn skip bridging,
 * bun assumes a current version.
 */
function getPackageManagerVersionSafe(
  packageManager: PackageManager,
  root: string
): string | null {
  const key = `${packageManager}:${root}`;
  const cached = packageManagerVersionCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let version: string | null = null;
  try {
    version = getPackageManagerVersion(packageManager, root);
  } catch (e) {
    logger.verbose(
      `Failed to determine the ${packageManager} version in "${root}".`,
      e
    );
  }
  packageManagerVersionCache.set(key, version);
  return version;
}

/**
 * `getPackageManagerVersionSafe` without blocking on the version probe, for
 * the daemon to call while it serves clients. Shares its cache.
 */
export async function getPackageManagerVersionSafeAsync(
  packageManager: PackageManager,
  root: string
): Promise<string | null> {
  const key = `${packageManager}:${root}`;
  const cached = packageManagerVersionCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let version = readVersionFromPackageManagerField(packageManager, root);
  if (!version) {
    try {
      const probe = getVersionProbe(packageManager, root);
      version = (await execAsync(probe.command, probe.options)).stdout.trim();
    } catch (e) {
      logger.verbose(
        `Failed to determine the ${packageManager} version in "${root}".`,
        e
      );
    }
  }
  version ||= null;
  packageManagerVersionCache.set(key, version);
  return version;
}

// Test-only: production never re-resolves a version mid-run.
export function clearPackageManagerVersionCache(): void {
  packageManagerVersionCache.clear();
}

/**
 * Gets the workspaces defined in the package manager configuration.
 * @returns workspaces defined in the package manager configuration, empty array if none are defined
 */
export function getPackageWorkspaces(
  packageManager: PackageManager = detectPackageManager(),
  root: string = workspaceRoot
): string[] {
  let workspaces: string[] | undefined;

  if (
    packageManager === 'npm' ||
    packageManager === 'yarn' ||
    packageManager === 'bun'
  ) {
    const packageJson = readPackageJson(root);
    workspaces = Array.isArray(packageJson.workspaces)
      ? packageJson.workspaces
      : packageJson.workspaces?.packages;
  } else if (packageManager === 'pnpm') {
    const pnpmWorkspacePath = join(root, 'pnpm-workspace.yaml');
    if (existsSync(pnpmWorkspacePath)) {
      const { packages } =
        readYamlFile<{ packages: string[] }>(pnpmWorkspacePath) ?? {};
      workspaces = packages;
    }
  }

  return workspaces ?? [];
}

/**
 * Adds a package to the workspaces defined in the package manager configuration.
 * If the package is already included in the workspaces, it will not be added again.
 * @param packageManager The package manager to use. If not provided, it will be detected based on the lock file.
 * @param workspaces The workspaces to add the package to. Defaults to the workspaces defined in the package manager configuration.
 * @param root The directory the commands will be ran inside of. Defaults to the current workspace's root.
 * @param packagePath The path of the package to add to the workspaces
 */
export function addPackagePathToWorkspaces(
  packagePath: string,
  packageManager: PackageManager = detectPackageManager(),
  workspaces: string[] = getPackageWorkspaces(packageManager),
  root: string = workspaceRoot
): void {
  if (
    packageManager === 'npm' ||
    packageManager === 'yarn' ||
    packageManager === 'bun'
  ) {
    workspaces.push(packagePath);
    const packageJson = readPackageJson(root);
    const updatedPackageJson = {
      ...packageJson,
      workspaces:
        !packageJson.workspaces || Array.isArray(packageJson.workspaces)
          ? workspaces
          : { ...packageJson.workspaces, packages: workspaces },
    };
    const packageJsonPath = join(root, 'package.json');
    writeJsonFile(packageJsonPath, updatedPackageJson);
  } else if (packageManager === 'pnpm') {
    const {
      parseDocument,
      Scalar,
      YAMLMap,
      YAMLSeq,
      stringify: YAMLStringify,
    } = loadYaml();
    const pnpmWorkspacePath = join(root, 'pnpm-workspace.yaml');
    if (existsSync(pnpmWorkspacePath)) {
      const pnpmWorkspaceDocument = parseDocument(
        readFileIfExisting(pnpmWorkspacePath)
      );
      const pnpmWorkspaceContents: ParsedNode | null =
        pnpmWorkspaceDocument.contents;
      if (!pnpmWorkspaceContents) {
        writeFileSync(
          pnpmWorkspacePath,
          YAMLStringify({
            packages: [packagePath],
          })
        );
      } else if (pnpmWorkspaceContents instanceof YAMLMap) {
        const packages: Pair | undefined = pnpmWorkspaceContents.items.find(
          (item: Pair) => {
            return item.key instanceof Scalar
              ? item.key?.value === 'packages'
              : item.key === 'packages';
          }
        );
        if (packages) {
          if (packages.value instanceof YAMLSeq === false) {
            packages.value = new YAMLSeq();
          }
          (packages.value as YAMLSeqType).items ??= [];
          (packages.value as YAMLSeqType).items.push(packagePath);
        } else {
          // if the 'packages' key doesn't exist, create it
          const packagesSeq = new YAMLSeq();
          packagesSeq.items ??= [];
          packagesSeq.items.push(packagePath);

          pnpmWorkspaceDocument.add(
            pnpmWorkspaceDocument.createPair('packages', packagesSeq)
          );
        }
        writeFileSync(pnpmWorkspacePath, YAMLStringify(pnpmWorkspaceContents));
      }
    } else {
      // If the file doesn't exist, create it
      writeFileSync(
        pnpmWorkspacePath,
        YAMLStringify({
          packages: [packagePath],
        })
      );
    }
  }
}
