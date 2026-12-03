import { logger, type ExecutorContext } from '@nx/devkit';
import {
  describeRefusal,
  ensureOwnedPrivateDir,
  ensureSafeSharedRoot,
  FileLock,
  getInvocationAncestorPids,
  hashObject,
  homeDirIsDistinctFromSharedTmp,
  IS_WASM,
  isCI,
  isSafeAncestry,
  NX_HOME_TMP_DIR,
  NX_TMP_DIR,
  NX_USER_TMP_DIR,
  quoteShellArg,
  runCommandsExecutor,
} from '@nx/devkit/internal';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Schema } from './schema';

const skipOnThisMachine =
  'To skip the install on this machine, set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1.';

export async function installBrowsersExecutor(
  options: Schema,
  context: ExecutorContext
): Promise<{ success: boolean }> {
  const skipReason = getSkipReason();
  if (skipReason) {
    logger.info(`Skipping the Playwright browser install: ${skipReason}.`);
    return { success: true };
  }

  const { projectName } = context;
  if (!projectName) {
    throw new Error(
      'The "@nx/playwright:install-browsers" executor must be run for a project.'
    );
  }

  const projectRoot = context.projectsConfigurations.projects[projectName].root;
  const browsers = options.browsers ?? [];

  const browsersFolder = await getBrowsersFolder(
    browsers,
    projectRoot,
    context
  );
  if (browsersFolder && !canWriteFolder(browsersFolder)) {
    logger.info(
      `Skipping the Playwright browser install: ${browsersFolder} is not writable by this user.`
    );
    return { success: true };
  }

  const installLock = IS_WASM ? null : openInstallLock();
  const lock = installLock?.lock;
  if (lock && !lock.tryLock()) {
    logger.info('Waiting for another Playwright browser install to finish...');
    do {
      await lock.wait();
    } while (!lock.tryLock());
  }

  try {
    const record = installLock
      ? getInstallRecord(installLock.folder, {
          browsers,
          browsersFolder,
          withDeps: options.withDeps,
          projectRoot: join(context.root, projectRoot),
        })
      : null;
    if (record?.isDoneInThisRun()) {
      logger.info(
        'Skipping the Playwright browser install: an earlier install in this run installed these browsers with the same Playwright.'
      );
      return { success: true };
    }
    if (
      shouldInstallSystemPackages(options.withDeps) &&
      !(await installSystemPackages(
        browsers,
        options.withDeps === true,
        projectRoot,
        context
      ))
    ) {
      logger.error(
        `Installing the system packages for the Playwright browsers failed. To skip them, install them another way and set "installBrowsers": { "withDeps": false } in the @nx/playwright/plugin options in nx.json. ${skipOnThisMachine}`
      );
      return { success: false };
    }
    // Playwright's install also deletes the browsers no Playwright copy links to,
    // and a copy writes its link only when it runs the install from its path.
    const cleanupRequested = !skipsBrowserCleanup();
    const cleanupBlocker = !cleanupRequested
      ? null
      : installLock
        ? clearInstallRecords(installLock.folder)
        : 'the install lock is unavailable';
    if (cleanupBlocker) {
      logger.warn(
        `Installing the Playwright browsers without removing unused ones: ${cleanupBlocker}.`
      );
    }
    const { success } = await runPlaywright(
      ['install', ...browsers],
      projectRoot,
      context,
      cleanupRequested && !cleanupBlocker
        ? {}
        : { env: { PLAYWRIGHT_SKIP_BROWSER_GC: '1' } }
    );
    if (!success) {
      logger.error(
        `The Playwright browser install failed. ${skipOnThisMachine} To stop inferring it, set "installBrowsers": false in the @nx/playwright/plugin options in nx.json.`
      );
    } else if (!cleanupBlocker) {
      // Its key says cleanup ran, so a record would skip the next attempt at it.
      record?.markDoneInThisRun();
    }
    return { success };
  } finally {
    lock?.unlock();
  }
}

export default installBrowsersExecutor;

// Installs take turns through this lock: a second apt run fails at once,
// Playwright doesn't lock its apt step, and its folder lock backs off. Other
// accounts can hold this lock only if this user opens its folder, or a folder
// above it, to them.
function openInstallLock(): { lock: FileLock; folder: string } | null {
  const problems: string[] = [];
  const shared = ensureSafeSharedRoot(NX_TMP_DIR);
  if (shared.status === 'ok') {
    const lock = openLockIn(NX_USER_TMP_DIR, problems);
    if (lock) {
      return { lock, folder: NX_USER_TMP_DIR };
    }
  } else {
    problems.push(describeRefusal(shared.refusal));
  }
  if (NX_HOME_TMP_DIR && homeDirIsDistinctFromSharedTmp()) {
    // The wait reopens the lock path, so an account that can write a level above
    // ~/.nx could swap in a lock it holds. ensureSafeSharedRoot judges /tmp/.nx.
    const ancestry = isSafeAncestry(dirname(NX_HOME_TMP_DIR));
    if (ancestry.status === 'refused') {
      problems.push(describeRefusal(ancestry.refusal));
    } else {
      const lock = openLockIn(NX_HOME_TMP_DIR, problems);
      if (lock) {
        return { lock, folder: NX_HOME_TMP_DIR };
      }
    }
  }
  logger.warn(
    `Installing the Playwright browsers without waiting for other installs: ${problems.join(
      '; '
    )}.`
  );
  return null;
}

// An existing private directory can pass the guard even when this process
// cannot create the lock file, so a failed open falls back as well.
function openLockIn(folder: string, problems: string[]): FileLock | null {
  const owned = ensureOwnedPrivateDir(folder);
  if (owned.status === 'refused') {
    problems.push(describeRefusal(owned.refusal));
    return null;
  }
  const lockFile = join(folder, 'playwright-install.lock');
  try {
    return new FileLock(lockFile);
  } catch (e) {
    problems.push(
      `could not open ${lockFile}: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}

interface InstallRecord {
  isDoneInThisRun(): boolean;
  markDoneInThisRun(): void;
}

// Within one nx run, installs with the same key give the same result, so the
// first one records it and the rest skip their Playwright calls. Callers hold
// the lock. A record that can't be read makes the install run in full.
function getInstallRecord(
  folder: string,
  install: {
    browsers: string[];
    browsersFolder: string | null;
    withDeps: boolean | undefined;
    projectRoot: string;
  }
): InstallRecord | null {
  const run = getRunId();
  const cli = run ? findPlaywrightCli(install.projectRoot) : null;
  if (!run || !cli) {
    return null;
  }
  const key = hashObject({
    cli,
    browsers: install.browsers,
    browsersFolder: install.browsersFolder,
    withDepsSet: install.withDeps === true,
    systemPackages: shouldInstallSystemPackages(install.withDeps),
    skipBrowserGc: skipsBrowserCleanup(),
    hostPlatformOverride: process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE || null,
  });
  const file = getInstallRecordFile(folder);
  const readRuns = (): Record<string, unknown> => {
    try {
      const runs = JSON.parse(readFileSync(file, 'utf-8'))?.runs;
      return typeof runs === 'object' && runs !== null ? runs : {};
    } catch {
      return {};
    }
  };
  const installsOf = (runs: Record<string, unknown>): string[] => {
    const installs = runs[run];
    return Array.isArray(installs) ? installs : [];
  };
  return {
    isDoneInThisRun: () => installsOf(readRuns()).includes(key),
    markDoneInThisRun: () => {
      try {
        const runs = readRuns();
        const otherLiveRuns = Object.entries(runs).filter(
          ([other]) => other !== run && isRunLive(other)
        );
        writeFileSync(
          file,
          JSON.stringify({
            runs: Object.fromEntries([
              ...otherLiveRuns,
              [run, [...installsOf(runs), key]],
            ]),
          })
        );
      } catch {}
    },
  };
}

function getInstallRecordFile(folder: string): string {
  return join(folder, 'playwright-install-run.json');
}

// Unset, the install keeps unused browsers.
function skipsBrowserCleanup(): boolean {
  return (
    readPlaywrightEnv('PLAYWRIGHT_SKIP_BROWSER_GC') === undefined ||
    readPlaywrightBooleanEnv('PLAYWRIGHT_SKIP_BROWSER_GC')
  );
}

// Playwright's cleanup keeps only what each linked copy needs on the current
// host platform, so it can delete browsers that any run's record vouches for.
// Returns why the records couldn't be removed, or null.
function clearInstallRecords(folder: string): string | null {
  const file = getInstallRecordFile(folder);
  try {
    unlinkSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return `could not delete ${file}: ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
  }
  return null;
}

// Overlapping nx runs share the record file. A run's entry is dropped once its
// process is gone or its pid belongs to a process started at another time, and
// kept when neither can be checked.
function isRunLive(run: string): boolean {
  const at = run.indexOf('@');
  const pid = at > 0 ? Number(run.slice(0, at)) : NaN;
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
  }
  const started = getProcessStartTime(pid);
  return started === null || run === `${pid}@${started}`;
}

// The innermost nx process, so an nx command run inside a long-lived nx task is
// a run of its own, with its start time so a later run reusing the pid differs.
function getRunId(): string | null {
  const pid = getInvocationAncestorPids().at(-1);
  if (pid === undefined) {
    return null;
  }
  const started = getProcessStartTime(pid);
  return started === null ? null : `${pid}@${started}`;
}

function getProcessStartTime(pid: number): string | null {
  try {
    switch (process.platform) {
      case 'linux': {
        // Field 22, in clock ticks since boot. Field 2 is the process name in
        // parentheses and can hold spaces, so fields are counted after it.
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
        const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        const bootId = readFileSync(
          '/proc/sys/kernel/random/boot_id',
          'utf-8'
        ).trim();
        return ticks ? `${bootId}:${ticks}` : null;
      }
      case 'darwin': {
        // lstart follows the time zone and locale, which a task's .env can set.
        const { status, stdout } = spawnSync(
          'ps',
          ['-o', 'lstart=', '-p', String(pid)],
          {
            encoding: 'utf-8',
            windowsHide: true,
            env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
          }
        );
        return status === 0 && stdout.trim() ? stdout.trim() : null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// run-commands puts every node_modules/.bin from the project folder up on
// PATH, so the first one with playwright runs the install.
function findPlaywrightCli(projectRoot: string): string | null {
  for (let dir = projectRoot; ; dir = dirname(dir)) {
    const cli = join(dir, 'node_modules', '.bin', 'playwright');
    if (existsSync(cli)) {
      try {
        return realpathSync(cli);
      } catch {
        return null;
      }
    }
    if (dirname(dir) === dir) {
      return null;
    }
  }
}

function getSkipReason(): string | null {
  if (readPlaywrightBooleanEnv('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD')) {
    return 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set';
  }
  return null;
}

// Mirrors Playwright's `getFromENV`, which falls back to npm config variables.
function readPlaywrightEnv(name: string): string | undefined {
  return (
    process.env[name] ??
    process.env[`npm_config_${name.toLowerCase()}`] ??
    process.env[`npm_package_config_${name.toLowerCase()}`]
  );
}

// Mirrors Playwright's `getAsBooleanFromENV`.
function readPlaywrightBooleanEnv(name: string): boolean {
  const value = readPlaywrightEnv(name);
  return !!value && value !== 'false' && value !== '0';
}

/**
 * The folder Playwright installs the browsers into, resolved the way
 * Playwright's registry does. `null` when the platform has no default folder,
 * or when the dry run for `0` names no package folder.
 */
async function getBrowsersFolder(
  browsers: string[],
  projectRoot: string,
  context: ExecutorContext
): Promise<string | null> {
  const configured = readPlaywrightEnv('PLAYWRIGHT_BROWSERS_PATH');
  if (configured === '0') {
    return getPackageBrowsersFolder(browsers, projectRoot, context);
  }
  const folder = configured || getDefaultBrowsersFolder();
  if (!folder) {
    return null;
  }
  // The install runs from the project folder.
  return isAbsolute(folder)
    ? folder
    : resolve(
        readPlaywrightEnv('INIT_CWD') || join(context.root, projectRoot),
        folder
      );
}

// For `0`, Playwright keeps the browsers in the playwright-core package of the
// CLI that runs the install, which its dry run names. Channels print `<system>`.
async function getPackageBrowsersFolder(
  browsers: string[],
  projectRoot: string,
  context: ExecutorContext
): Promise<string | null> {
  const { success, terminalOutput } = await runPlaywright(
    ['install', '--dry-run', ...browsers],
    projectRoot,
    context,
    { streamOutput: false }
  );
  if (!success) {
    return null;
  }
  for (const line of terminalOutput.split(/\r?\n/)) {
    const location = line.trim().match(/^Install location:\s+(.+)$/)?.[1];
    if (
      location &&
      isAbsolute(location) &&
      basename(dirname(location)) === '.local-browsers'
    ) {
      return dirname(location);
    }
  }
  return null;
}

function getDefaultBrowsersFolder(): string | null {
  switch (process.platform) {
    case 'linux':
      return join(
        process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
        'ms-playwright'
      );
    case 'darwin':
      return join(homedir(), 'Library', 'Caches', 'ms-playwright');
    case 'win32':
      return join(
        process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
        'ms-playwright'
      );
    default:
      return null;
  }
}

// Playwright creates a missing folder, so the closest existing ancestor
// decides. Against a folder it can't write, Playwright retries its lock for
// about 10 minutes before failing.
function canWriteFolder(folder: string): boolean {
  let existing = folder;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) {
      return false;
    }
    existing = parent;
  }
  try {
    accessSync(existing, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function shouldInstallSystemPackages(withDeps: boolean | undefined): boolean {
  return withDeps ?? (process.platform === 'linux' && !!isCI());
}

// Playwright installs system packages only on Linux and Windows.
async function installSystemPackages(
  browsers: string[],
  withDepsSet: boolean,
  projectRoot: string,
  context: ExecutorContext
): Promise<boolean> {
  switch (process.platform) {
    case 'linux':
      return installLinuxSystemPackages(
        browsers,
        withDepsSet,
        projectRoot,
        context
      );
    case 'win32':
      return (
        await runPlaywright(['install-deps', ...browsers], projectRoot, context)
      ).success;
    default:
      return true;
  }
}

async function installLinuxSystemPackages(
  browsers: string[],
  withDepsSet: boolean,
  projectRoot: string,
  context: ExecutorContext
): Promise<boolean> {
  if (
    spawnSync('apt-get', ['--version'], {
      stdio: 'ignore',
      windowsHide: true,
    }).error
  ) {
    logger.info(
      'Skipping the Playwright system packages: Playwright installs them with apt-get, which this machine does not have.'
    );
    return true;
  }
  // Before 1.60, and on platforms Playwright has no package list for, the dry
  // run exits 0 without checking. Only the line from 1.60 confirms the packages.
  const dryRun = await runPlaywright(
    ['install-deps', '--dry-run', ...browsers],
    projectRoot,
    context,
    { streamOutput: false }
  );
  if (dryRun.success) {
    if (
      dryRun.terminalOutput
        .split(/\r?\n/)
        .some(
          (line) => line.trim() === 'All system dependencies are installed.'
        )
    ) {
      return true;
    }
    // Unchecked, apt would run on every install, and it fails where a package
    // name from Playwright's list doesn't exist.
    if (!withDepsSet) {
      logger.info(
        'Skipping the Playwright system packages: Playwright did not check which ones are missing. To install them anyway, set "installBrowsers": { "withDeps": true } in the @nx/playwright/plugin options in nx.json.'
      );
      return true;
    }
  }
  // Without root, Playwright asks for a password, which fails or blocks the task.
  // The dry run also reports packages headless tests don't need, such as xvfb.
  if (!withDepsSet && !canRunAsRootWithoutPassword()) {
    logger.info(
      'Skipping the Playwright system packages: the dry run could not confirm that all system packages are installed, and this user cannot run apt-get as root without a password. To install them anyway, set "installBrowsers": { "withDeps": true } in the @nx/playwright/plugin options in nx.json.'
    );
    return true;
  }
  return (
    await runPlaywright(['install-deps', ...browsers], projectRoot, context)
  ).success;
}

// Playwright gets root for apt-get through sudo when it exists, and through
// `su root` otherwise, which asks for root's password.
function canRunAsRootWithoutPassword(): boolean {
  return (
    process.getuid?.() === 0 ||
    spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', windowsHide: true })
      .status === 0
  );
}

// Runs through run-commands from the project folder, like the e2e targets'
// `playwright test`, so both resolve the same `playwright` binary.
async function runPlaywright(
  args: string[],
  projectRoot: string,
  context: ExecutorContext,
  {
    streamOutput = true,
    env,
  }: { streamOutput?: boolean; env?: Record<string, string> } = {}
): Promise<{ success: boolean; terminalOutput: string }> {
  return runCommandsExecutor(
    {
      command: ['playwright', ...args.map((arg) => quoteShellArg(arg))].join(
        ' '
      ),
      cwd: projectRoot,
      streamOutput,
      env,
      __unparsed__: [],
    },
    context
  );
}
