// e2e projects compile this source directly, so they need the shim pulled in here.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./untyped-modules.d.ts" />

import { ensureDirSync, moveSync, removeSync } from 'fs-extra';
import * as isCI from 'is-ci';
import {
  createFile,
  directoryExists,
  tmpBackupNgCliProjPath,
  tmpBackupProjPath,
  updateFile,
  updateJson,
} from './file-utils';
import {
  e2eCwd,
  getLatestLernaVersion,
  getPublishedVersion,
  getSelectedPackageManager,
  getStrippedEnvironmentVariables,
  isVerbose,
  isVerboseE2ERun,
} from './get-env-info';

import { output, readJsonFile } from '@nx/devkit';
import { typescriptVersion as defaultTypescriptVersion } from '@nx/js/src/utils/versions';
import { dump } from '@zkochan/js-yaml';
import { execFileSync, execSync, ExecSyncOptions } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { performance, PerformanceMeasure } from 'node:perf_hooks';
// Nx's cache-restore copy: copies a folder's entries in parallel and keeps
// symlinks as written, several times faster than fs-extra's copySync for a workspace.
import { copy as copyWorkspace } from 'nx/src/native';
import { resetWorkspaceContext } from 'nx/src/utils/workspace-context';
import {
  getPackageManagerCommand,
  isExecSyncError,
  runCLI,
  RunCmdOpts,
  runCommand,
} from './command-utils';
import { execSyncRecorded, recordStep } from './cast-recorder';
import { logError, logInfo } from './log-utils';

let projName: string;

const defaultAngularCliVersion: string = readJsonFile(
  require.resolve('@angular/cli/package.json')
).version;

// TODO(jack): we should tag the projects (e.g. tags: ['package']) and filter from that rather than hard-code packages.
const nxPackages = [
  `@nx/angular`,
  `@nx/conformance`,
  `@nx/cypress`,
  `@nx/docker`,
  `@nx/eslint-plugin`,
  `@nx/express`,
  `@nx/esbuild`,
  `@nx/gradle`,
  `@nx/jest`,
  `@nx/js`,
  `@nx/eslint`,
  '@nx/maven',
  `@nx/nest`,
  `@nx/next`,
  `@nx/node`,
  `@nx/nuxt`,
  `@nx/owners`,
  `@nx/oxlint`,
  `@nx/plugin`,
  `@nx/playwright`,
  `@nx/rolldown`,
  `@nx/rollup`,
  `@nx/react`,
  `@nx/remix`,
  `@nx/rsbuild`,
  `@nx/rspack`,
  `@nx/storybook`,
  `@nx/vue`,
  `@nx/vite`,
  `@nx/vitest`,
  `@nx/web`,
  `@nx/webpack`,
  `@nx/react-native`,
  `@nx/expo`,
  '@nx/dotnet',
  `@nx/module-federation`,
  `@nx/workspace`,
] as const;

type NxPackage = (typeof nxPackages)[number];

export function openInEditor(projectDirectory: string = tmpProjPath()) {
  if (process.env.NX_E2E_EDITOR) {
    const editor = process.env.NX_E2E_EDITOR;
    execSync(`${editor} ${projectDirectory}`, {
      stdio: 'inherit',
    });
  }
}

/**
 * Locate a pre-built base workspace template for this package manager and preset,
 * produced by the `populate-e2e-base-workspace` task and restored via Nx cache on
 * each agent. Combinations that were not pre-built fall back to building the
 * workspace the original way.
 */
function sharedBaseWorkspacePath(
  packageManager: string,
  preset: string
): string | null {
  if (process.env.NX_E2E_SKIP_SHARED_BASE === 'true') {
    return null;
  }
  const candidate = join(
    __dirname,
    '..',
    '..',
    'dist',
    'local-registry',
    'proj-backup',
    `${packageManager}-${preset}.tar`
  );
  return existsSync(candidate) ? candidate : null;
}

/**
 * pnpm writes the absolute store path into node_modules/.modules.yaml and refuses to
 * touch the tree when it no longer matches (ERR_PNPM_UNEXPECTED_STORE). The template
 * is built on a different machine from the one that seeds a workspace out of it, so
 * repoint the record at this machine's store. Reinstalling would also fix it, and
 * would cost the whole saving the template exists for.
 */
function alignPnpmStoreDir(workspace: string): void {
  const modulesYaml = join(workspace, 'node_modules', '.modules.yaml');
  if (!existsSync(modulesYaml)) {
    return;
  }
  const storeDir = execSync('pnpm store path', {
    cwd: workspace,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const contents = readFileSync(modulesYaml, 'utf-8');
  // Rewritten in place rather than re-dumped: pnpm 10 writes plain YAML and pnpm 11
  // a JSON-ish dialect, and only this one value is machine-specific.
  const updated = contents.replace(
    /^(\s*"?storeDir"?\s*:\s*)("[^"]*"|[^,\n]*)/m,
    (_match, key) => `${key}${JSON.stringify(storeDir)}`
  );
  if (updated !== contents) {
    writeFileSync(modulesYaml, updated);
  }
}

/**
 * pnpm bin shims hardcode absolute NODE_PATHs, so a copied workspace's shims still
 * resolve the hidden hoist dir (node_modules/.pnpm/node_modules) of the original.
 */
function repointPnpmBinShims(
  workspace: string,
  from: string,
  to: string
): void {
  const [fromDir, toDir] = [`${from}/`, `${to}/`];
  const visit = (dir: string, depth: number) => {
    const binDir = join(dir, 'node_modules', '.bin');
    if (existsSync(binDir)) {
      for (const name of readdirSync(binDir)) {
        const shim = join(binDir, name);
        // Symlinked bins point into the store; rewriting them would edit the store.
        if (!lstatSync(shim).isFile()) continue;
        const contents = readFileSync(shim, 'utf-8');
        if (contents.includes(fromDir)) {
          writeFileSync(shim, contents.split(fromDir).join(toDir));
        }
      }
    }
    if (depth === 0) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'node_modules' &&
        !entry.name.startsWith('.')
      ) {
        visit(join(dir, entry.name), depth - 1);
      }
    }
  };
  visit(workspace, 2);
}

// Package managers whose workspace has already been built once in this process.
// The backup is only worth its full-tree copy once a suite asks for a second
// workspace, so the first build skips it.
const builtOnce = new Set<string>();

/**
 * Sets up a new project in the temporary project path
 * for the currently selected CLI.
 */
export function newProject({
  name = uniq('proj'),
  packageManager = getSelectedPackageManager(),
  packages,
  preset = 'apps',
  typescriptVersion,
  keepBackup = false,
}: {
  name?: string;
  packageManager?: 'npm' | 'yarn' | 'pnpm' | 'bun';
  readonly packages?: Array<NxPackage>;
  preset?: string;
  /** Override for suites pinned to an older TypeScript, e.g. Remix needs 5.x. */
  typescriptVersion?: string;
  /** Set when the file creates more than one workspace: keeps the installed
   * workspace so later newProject() calls copy it instead of installing again. */
  keepBackup?: boolean;
} = {}): string {
  const newProjectStart = performance.mark('new-project:start');
  try {
    const projScope = 'proj';
    const stagingDirectory = `${e2eCwd}/${projScope}`;

    let createNxWorkspaceMeasure: PerformanceMeasure | undefined;
    let packageInstallMeasure: PerformanceMeasure | undefined;
    let builtHere = false;

    // Namespace by package manager to avoid conflicts in test suites which include multiple package managers
    const backupPath = tmpBackupProjPath(packageManager);

    if (!directoryExists(backupPath)) {
      const createNxWorkspaceStart = performance.mark(
        'create-nx-workspace:start'
      );
      // Seed from the pre-built template when one exists for this package
      // manager and preset, instead of running the ~40-70s create-nx-workspace.
      const sharedBase = sharedBaseWorkspacePath(packageManager, preset);
      if (sharedBase) {
        removeSync(stagingDirectory);
        ensureDirSync(stagingDirectory);
        // Its own process because newProject() is synchronous and tar-stream is not.
        recordStep('extract the shared base workspace', () =>
          execFileSync(
            process.execPath,
            [
              join(
                __dirname,
                '..',
                '..',
                'scripts',
                'local-registry',
                'extract-e2e-base-workspace.mjs'
              ),
              sharedBase,
              stagingDirectory,
            ],
            { stdio: 'pipe' }
          )
        );
        if (packageManager === 'pnpm') {
          alignPnpmStoreDir(stagingDirectory);
        }
        // runCreateWorkspace (the else branch) sets the module-level projName as a
        // side effect that downstream helpers (packageInstall ->
        // getPackageManagerCommand) rely on; mirror it when seeding from the template.
        projName = projScope;
      } else {
        runCreateWorkspace(projScope, {
          preset,
          packageManager,
        });
      }
      const createNxWorkspaceEnd = performance.mark('create-nx-workspace:end');
      createNxWorkspaceMeasure = performance.measure(
        'create-nx-workspace',
        createNxWorkspaceStart.name,
        createNxWorkspaceEnd.name
      );

      // npm strips protected config keys like _authToken from the env it
      // passes to child processes (npx nx ...), so npm publish needs the
      // token in a config file; the workspace .npmrc keeps it scoped to the
      // test project instead of mutating user-level config.
      const registryPort = process.env.NX_LOCAL_REGISTRY_PORT ?? '4873';
      const npmrcLines = [
        `//localhost:${registryPort}/:_authToken=secretVerdaccioToken`,
      ];
      // Workaround: pnpm defaults to frozen-lockfile in CI, but e2e tests
      // dynamically add packages after workspace creation
      if (isCI && packageManager === 'pnpm') {
        npmrcLines.unshift('prefer-frozen-lockfile=false');
      }
      updateFile('.npmrc', npmrcLines.join('\n'));

      let packagesToInstall: Array<NxPackage> = [];
      if (!packages) {
        console.warn(
          'ATTENTION: All packages are installed into the new workspace. To make this test faster, please pass the subset of packages that this test needs by passing a packages array in the options'
        );
        packagesToInstall = [...nxPackages];
      } else if (packages.length > 0) {
        packagesToInstall = packages;
      }

      if (packagesToInstall.length) {
        const packageInstallStart = performance.mark('packageInstall:start');
        packageInstall(packagesToInstall.join(` `), projScope);
        // npm auto-installs @phenomnomnominal/tsquery's unbounded
        // `typescript: >3.0.0` peer, landing TS 7 (which dropped the CJS
        // `SyntaxKind` tsquery reads at load time) in the single hoisted slot.
        // Installing typescript directly reclaims that slot. pnpm/yarn resolve
        // peers per dependent, so they are unaffected.
        // TODO: remove once tsquery bounds its peer or nx stops depending on it.
        if (packageManager === 'npm') {
          packageInstall('typescript', projScope, defaultTypescriptVersion);
        }
        const packageInstallEnd = performance.mark('packageInstall:end');
        packageInstallMeasure = performance.measure(
          'packageInstall',
          packageInstallStart.name,
          packageInstallEnd.name
        );
      } else {
        console.info('No packages to install');
      }
      // stop the daemon
      execSyncRecorded(
        `${getPackageManagerCommand({ packageManager }).runNx} reset`,
        {
          cwd: stagingDirectory,
          stdio: isVerbose() ? 'inherit' : 'pipe',
          env: getStrippedEnvironmentVariables(stagingDirectory),
        }
      );

      if (keepBackup || builtOnce.has(packageManager)) {
        recordStep('save a copy of the workspace for later tests', () =>
          copyWorkspace(stagingDirectory, backupPath)
        );
      } else {
        builtOnce.add(packageManager);
      }
      builtHere = true;
    }
    projName = name;

    const projectDirectory = tmpProjPath();
    if (builtHere) {
      // Nothing has copied this workspace yet, so pnpm's links still resolve;
      // renaming it into place avoids the reinstall below.
      if (resolve(stagingDirectory) !== resolve(projectDirectory)) {
        moveSync(stagingDirectory, projectDirectory);
      }
    } else {
      recordStep('copy the saved workspace', () =>
        copyWorkspace(backupPath, projectDirectory)
      );
    }

    const dependencies = readJsonFile(
      `${projectDirectory}/package.json`
    ).devDependencies;
    const missingPackages = (packages || []).filter((p) => !dependencies[p]);

    if (missingPackages.length > 0) {
      packageInstall(missingPackages.join(` `), projName);
    } else if (!builtHere && packageManager === 'pnpm') {
      // pnpm creates sym links to the pnpm store,
      // we need to run the install again after copying the temp folder
      try {
        execSyncRecorded(
          getPackageManagerCommand().install,
          {
            cwd: projectDirectory,
            stdio: 'pipe',
            env: { CI: 'true', ...process.env },
            encoding: 'utf-8',
          },
          { tty: true }
        );
        // pnpm 12 skips an install whose lockfile is unchanged, so the copied bin
        // shims keep NODE_PATHs into the staging directory the backup was built in.
        repointPnpmBinShims(
          projectDirectory,
          join(realpathSync(e2eCwd), projScope),
          realpathSync(projectDirectory)
        );
      } catch (e) {
        console.log('newProject() - reinstall pnpm dependencies failed');
        console.error('Full error:', e);
        throw e;
      }
    }

    // Apply suite-specific versions after copying the shared package-manager
    // backup so they work for every package manager without changing the backup.
    // pnpm 12.4.2's `add` keeps the backup's `~` range and installs its newest
    // match, so write the exact version to package.json and install.
    if (
      typescriptVersion &&
      readJsonFile(`${projectDirectory}/package.json`).devDependencies
        ?.typescript !== typescriptVersion
    ) {
      updateJson('package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          typescript: typescriptVersion,
        };
        // npm fails the install when the version is outside the @nx/*
        // packages' optional `typescript` peer range; pnpm and yarn only warn.
        if (packageManager === 'npm') {
          json.overrides = { ...json.overrides, typescript: '$typescript' };
        }
        return json;
      });
      execSync(getPackageManagerCommand({ path: projectDirectory }).install, {
        cwd: projectDirectory,
        stdio: isVerbose() ? 'inherit' : 'pipe',
        env: process.env,
        encoding: 'utf-8',
      });
    }

    const newProjectEnd = performance.mark('new-project:end');
    const perfMeasure = performance.measure(
      'newProject',
      newProjectStart.name,
      newProjectEnd.name
    );

    logInfo(
      `NX`,
      `E2E created a project: ${projectDirectory} in ${
        perfMeasure.duration / 1000
      } seconds
${
  createNxWorkspaceMeasure
    ? `create-nx-workspace: ${
        createNxWorkspaceMeasure.duration / 1000
      } seconds\n`
    : ''
}${
        packageInstallMeasure
          ? `packageInstall: ${packageInstallMeasure.duration / 1000} seconds\n`
          : ''
      }`
    );

    openInEditor(projectDirectory);
    return projScope;
  } catch (e) {
    logError(
      `Failed to set up project for e2e tests.`,
      e instanceof Error ? e.message : undefined
    );
    throw e;
  }
}

export function runCreateWorkspace(
  name: string,
  {
    preset,
    template,
    appName,
    style,
    base,
    packageManager,
    extraArgs,
    useDetectedPm = false,
    cwd = e2eCwd,
    bundler,
    routing,
    useReactRouter,
    standaloneApi,
    docker,
    nextAppDir,
    nextSrcDir,
    linter = 'eslint',
    // Deliberately NOT `create-nx-workspace`'s default, which is prettier while
    // oxfmt is pre-1.0: this exercises the oxfmt path across every suite rather
    // than only the dedicated one. Suites that need prettier pass it explicitly.
    formatter = 'oxfmt',
    unitTestRunner,
    e2eTestRunner,
    ssr,
    framework,
    prefix,
  }: {
    preset?: string;
    template?: string;
    appName?: string;
    style?: string;
    base?: string;
    packageManager?: 'npm' | 'yarn' | 'pnpm' | 'bun';
    extraArgs?: string;
    useDetectedPm?: boolean;
    cwd?: string;
    bundler?: 'webpack' | 'vite' | 'rspack' | 'esbuild';
    standaloneApi?: boolean;
    routing?: boolean;
    useReactRouter?: boolean;
    docker?: boolean;
    nextAppDir?: boolean;
    nextSrcDir?: boolean;
    linter?: 'none' | 'eslint';
    unitTestRunner?:
      | 'jest'
      | 'vitest'
      | 'vitest-angular'
      | 'vitest-analog'
      | 'none';
    e2eTestRunner?: 'cypress' | 'playwright' | 'jest' | 'detox' | 'none';
    formatter?: 'prettier' | 'oxfmt' | 'none';
    ssr?: boolean;
    framework?: string;
    prefix?: string;
  }
) {
  if (preset && template) {
    throw new Error(
      'Cannot specify both preset and template. Use one or the other.'
    );
  }
  if (!preset && !template) {
    throw new Error('Must specify either preset or template.');
  }

  projName = name;

  const pm = getPackageManagerCommand({ packageManager });

  // Needed for bun workarounds, see below
  const registry = execSync('npm config get registry').toString().trim();

  let command = `${pm.createWorkspace} ${name} --no-interactive`;

  if (preset) {
    command += ` --preset=${preset}`;
  }
  if (template) {
    command += ` --template=${template}`;
  }

  if (appName) {
    command += ` --appName=${appName}`;
  }
  if (style) {
    command += ` --style=${style}`;
  }

  if (bundler) {
    command += ` --bundler=${bundler}`;
  }

  if (nextAppDir !== undefined) {
    command += ` --nextAppDir=${nextAppDir}`;
  }

  if (nextSrcDir !== undefined) {
    command += ` --nextSrcDir=${nextSrcDir}`;
  }

  if (docker !== undefined) {
    command += ` --docker=${docker}`;
  }

  if (standaloneApi !== undefined) {
    command += ` --standaloneApi=${standaloneApi}`;
  }

  if (routing !== undefined) {
    command += ` --routing=${routing}`;
  }

  if (useReactRouter !== undefined) {
    command += ` --useReactRouter=${useReactRouter}`;
  }

  if (base) {
    command += ` --defaultBase="${base}"`;
  }

  if (packageManager && !useDetectedPm) {
    command += ` --package-manager=${packageManager}`;
  }

  if (linter) {
    command += ` --linter=${linter}`;
  }

  if (formatter) {
    command += ` --formatter=${formatter}`;
  }

  if (unitTestRunner) {
    command += ` --unitTestRunner=${unitTestRunner}`;
  }

  if (e2eTestRunner) {
    command += ` --e2eTestRunner=${e2eTestRunner}`;
  }

  if (framework) {
    command += ` --framework=${framework}`;
  }

  if (extraArgs) {
    command += ` ${extraArgs}`;
  }

  if (isCI) {
    command += ` --verbose`;
  }

  if (ssr !== undefined) {
    command += ` --ssr=${ssr}`;
  }

  if (prefix !== undefined) {
    command += ` --prefix=${prefix}`;
  }

  try {
    const create = execSyncRecorded(
      `${command}${isVerbose() ? ' --verbose' : ''}`,
      {
        cwd,
        stdio: 'pipe',
        env: {
          CI: 'true',
          NX_VERBOSE_LOGGING: isCI ? 'true' : 'false',
          ...getStrippedEnvironmentVariables(),
        },
        encoding: 'utf-8',
      },
      { tty: true }
    );

    if (isVerbose()) {
      output.log({
        title: `Command: ${command}`,
        bodyLines: [create as string],
        color: 'green',
      });
    }

    return create;
  } catch (e) {
    if (!isExecSyncError(e)) throw e;
    logError(`Original command: ${command}`, `${e.stdout}\n\n${e.stderr}`);
    throw e;
  }
}

export function runCreatePlugin(
  name: string,
  {
    packageManager,
    extraArgs,
    useDetectedPm = false,
  }: {
    packageManager?: 'npm' | 'yarn' | 'pnpm' | 'bun';
    extraArgs?: string;
    useDetectedPm?: boolean;
  }
) {
  projName = name;

  const pm = getPackageManagerCommand({ packageManager });

  let command = `${
    pm.runUninstalledPackage
  } create-nx-plugin@${getPublishedVersion()} ${name} --nxCloud=skip --no-interactive`;

  if (packageManager && !useDetectedPm) {
    command += ` --package-manager=${packageManager}`;
  }

  if (extraArgs) {
    command += ` ${extraArgs}`;
  }

  try {
    const create = execSyncRecorded(
      `${command}${isVerbose() ? ' --verbose' : ''}`,
      {
        cwd: e2eCwd,
        stdio: 'pipe',
        env: process.env,
        encoding: 'utf-8',
      },
      { tty: true }
    );

    if (isVerbose()) {
      output.log({
        title: `Command: ${command}`,
        bodyLines: [create as string],
        color: 'green',
      });
    }

    return create;
  } catch (e) {
    if (!isExecSyncError(e)) throw e;
    logError(`Original command: ${command}`, `${e.stdout}\n\n${e.stderr}`);
    throw e;
  }
}

export function packageInstall(
  pkg: string,
  projName?: string,
  version = getPublishedVersion(),
  mode: 'dev' | 'prod' = 'dev'
) {
  const cwd = projName ? `${e2eCwd}/${projName}` : tmpProjPath();
  const pm = getPackageManagerCommand({ path: cwd });
  const pkgsWithVersions = pkg
    .split(' ')
    .map((pgk) => `${pgk}@${version}`)
    .join(' ');

  const command = `${
    mode === 'dev' ? pm.addDev : pm.addProd
  } ${pkgsWithVersions}`;

  try {
    const install = execSyncRecorded(
      command,
      {
        cwd,
        stdio: isVerbose() ? 'inherit' : 'pipe',
        env: process.env,
        encoding: 'utf-8',
      },
      { tty: true }
    );

    if (isVerbose()) {
      output.log({
        title: `Command: ${command}`,
        bodyLines: [install as string],
        color: 'green',
      });
    }

    return install;
  } catch (e) {
    if (!isExecSyncError(e)) throw e;
    logError(`Original command: ${command}`, `${e.stdout}\n\n${e.stderr}`);
    throw e;
  }
}

/**
 * Creates a new Angular CLI workspace or restores a cached one if exists.
 * `devDependencies` are installed with the workspace and kept in the cache.
 * @returns the workspace name
 */
export function runNgNew(
  packageManager = getSelectedPackageManager(),
  angularCliVersion = defaultAngularCliVersion,
  devDependencies: Record<string, string> = {}
): string {
  const pmc = getPackageManagerCommand({ packageManager });

  if (directoryExists(tmpBackupNgCliProjPath())) {
    const angularJson = JSON.parse(
      readFileSync(join(tmpBackupNgCliProjPath(), 'angular.json'), 'utf-8')
    );
    // the name of the workspace matches the name of the generated default app,
    // we need to reuse the same name that's cached in order to avoid issues
    // with tests relying on a different name
    projName = Object.keys(angularJson.projects)[0];
    // The cached Angular CLI workspace includes symlinked node_modules/.bin entries.
    // If cleanup left the destination behind, fs-extra will fail while overwriting
    // those links, so always start from a clean restore target.
    recordStep('copy the saved Angular CLI workspace', () => {
      removeSync(tmpProjPath());
      copyWorkspace(tmpBackupNgCliProjPath(), tmpProjPath());
    });

    if (isVerboseE2ERun()) {
      logInfo(
        `NX`,
        `E2E restored an Angular CLI project from cache: ${tmpProjPath()}`
      );
    }

    return projName;
  }

  projName = uniq('ng-proj');
  // Installed once below, after the ranges are pinned. Installing here would
  // resolve the latest minor, which npm then refuses to downgrade to the pin.
  const command = `${pmc.runUninstalledPackage} @angular/cli@${angularCliVersion} new ${projName} --package-manager=${packageManager} --skip-install`;
  execSyncRecorded(
    command,
    {
      cwd: e2eCwd,
      stdio: isVerbose() ? 'inherit' : 'pipe',
      env: process.env,
      encoding: 'utf-8',
    },
    { tty: true }
  );

  // ensure angular packages are installed with ~ instead of ^ to prevent
  // potential failures when new minor versions are released
  function updateAngularDependencies(dependencies: any): void {
    Object.keys(dependencies).forEach((key) => {
      if (key.startsWith('@angular/') || key.startsWith('@angular-devkit/')) {
        dependencies[key] = dependencies[key].replace(/^\^/, '~');
      }
    });
  }

  updateJson('package.json', (json) => {
    updateAngularDependencies(json.dependencies ?? {});
    updateAngularDependencies(json.devDependencies ?? {});
    json.devDependencies = { ...json.devDependencies, ...devDependencies };
    return json;
  });

  execSyncRecorded(
    pmc.install,
    {
      cwd: join(e2eCwd, projName),
      stdio: isVerbose() ? 'inherit' : 'pipe',
      env: process.env,
      encoding: 'utf-8',
    },
    { tty: true }
  );

  recordStep('save a copy of the Angular CLI workspace for later tests', () =>
    copyWorkspace(tmpProjPath(), tmpBackupNgCliProjPath())
  );

  if (isVerboseE2ERun()) {
    logInfo(`NX`, `E2E created an Angular CLI project: ${tmpProjPath()}`);
  }

  return projName;
}

export function newLernaWorkspace({
  name = uniq('lerna-proj'),
  packageManager = getSelectedPackageManager(),
} = {}): string {
  try {
    const projScope = name;
    projName = name;

    const pm = getPackageManagerCommand({ packageManager });

    createNonNxProjectDirectory(projScope, packageManager !== 'pnpm');

    if (packageManager === 'pnpm') {
      updateFile(
        'pnpm-workspace.yaml',
        dump({
          packages: ['packages/*'],
        })
      );
      updateFile(
        '.npmrc',
        'prefer-frozen-lockfile=false\nstrict-peer-dependencies=false\nauto-install-peers=true'
      );
    }

    if (isVerbose()) {
      logInfo(`NX`, `E2E test has created a lerna workspace: ${tmpProjPath()}`);
    }

    // We need to force the real latest version of lerna to depend on our locally published version of nx
    updateJson(`package.json`, (json) => {
      // yarn workspaces can only be enabled in private projects
      json.private = true;

      const nxVersion = getPublishedVersion();
      const overrides = {
        ...json.overrides,
        nx: nxVersion,
        '@nx/devkit': nxVersion,
      };
      if (packageManager === 'pnpm') {
        // pnpm 11 no longer reads the "pnpm" field in package.json; overrides
        // live in pnpm-workspace.yaml.
        updateFile(
          'pnpm-workspace.yaml',
          dump({
            packages: ['packages/*'],
            overrides,
          })
        );
      } else if (packageManager === 'yarn') {
        json.resolutions = {
          ...json.resolutions,
          ...overrides,
        };
      } else if (packageManager === 'bun') {
        json.overrides = {
          ...json.resolutions,
          ...overrides,
        };
      } else {
        json.overrides = overrides;
      }
      return json;
    });

    /**
     * Again, in order to ensure we override the required version relationships, we first install lerna as a devDep
     * before running `lerna init`.
     */
    execSync(
      `${pm.addDev} lerna@${getLatestLernaVersion()}${
        packageManager === 'pnpm'
          ? ' --workspace-root'
          : packageManager === 'yarn'
            ? ' -W'
            : ''
      }`,
      {
        cwd: tmpProjPath(),
        stdio: isVerbose() ? 'inherit' : 'pipe',
        env: { CI: 'true', ...process.env },
        encoding: 'utf-8',
      }
    );

    execSync(`${pm.runLerna} init`, {
      cwd: tmpProjPath(),
      stdio: isVerbose() ? 'inherit' : 'pipe',
      env: { CI: 'true', ...process.env },
      encoding: 'utf-8',
    });

    if (packageManager === 'pnpm') {
      // pnpm doesn't use the normal package.json packages field so lerna needs to be told that pnpm is the client.
      updateJson('lerna.json', (json) => {
        json.npmClient = 'pnpm';
        return json;
      });
    }

    execSync(pm.install, {
      cwd: tmpProjPath(),
      stdio: isVerbose() ? 'inherit' : 'pipe',
      env: { CI: 'true', ...process.env },
      encoding: 'utf-8',
    });

    // Format files to ensure no changes are made during lerna repair
    execSync(`${pm.runUninstalledPackage} prettier . --write`, {
      cwd: tmpProjPath(),
      stdio: 'ignore',
    });

    return projScope;
  } catch (e) {
    logError(
      `Failed to set up lerna workspace for e2e tests.`,
      e instanceof Error ? e.message : undefined
    );
    throw e;
  }
}

export function newWrappedNxWorkspace({
  name = uniq('wrapped'),
  pmc = getPackageManagerCommand(),
} = {}): (command: string, opts?: Partial<ExecSyncOptions>) => string {
  projName = name;
  ensureDirSync(tmpProjPath());
  runCommand(
    `${pmc.runUninstalledPackage} nx@latest init --use-dot-nx-installation`
  );
  return (command: string, opts: Partial<ExecSyncOptions> | undefined) => {
    if (process.platform === 'win32') {
      return runCommand(`./nx.bat ${command}`, { ...opts, failOnError: true });
    } else {
      return runCommand(`./nx ${command}`, { ...opts, failOnError: true });
    }
  };
}

export function getProjectName(): string {
  return projName;
}

export function tmpProjPath(path?: string) {
  return path ? `${e2eCwd}/${projName}/${path}` : `${e2eCwd}/${projName}`;
}

export function createNonNxProjectDirectory(
  name = uniq('proj'),
  addWorkspaces = true
) {
  projName = name;
  ensureDirSync(tmpProjPath());
  createFile(
    'package.json',
    JSON.stringify({
      name,
      workspaces: addWorkspaces ? ['packages/*'] : undefined,
    })
  );
}

export function createEmptyProjectDirectory(name = uniq('proj')) {
  projName = name;
  ensureDirSync(tmpProjPath());
}

export function uniq(prefix: string): string {
  // We need to ensure that the length of the random section of the name is of consistent length to avoid flakiness in tests
  const randomSevenDigitNumber = Math.floor(Math.random() * 10000000)
    .toString()
    .padStart(7, '0');
  return `${prefix}${randomSevenDigitNumber}`;
}

// Useful in order to cleanup space during CI to prevent `No space left on device` exceptions
export function cleanupProject({
  skipReset,
  ...opts
}: RunCmdOpts & { skipReset?: boolean } = {}) {
  if (process.env.NX_E2E_SKIP_PROJECT_CLEANUP) {
    resetWorkspaceContext();
    return;
  }
  if (isCI) {
    // Stopping the daemon is not required for tests to pass, but it cleans up background processes
    try {
      if (!skipReset) {
        runCLI('reset', opts);
      }
    } catch {} // ignore crashed daemon
    try {
      removeSync(tmpProjPath());
    } catch {}
  }
  resetWorkspaceContext();
}
