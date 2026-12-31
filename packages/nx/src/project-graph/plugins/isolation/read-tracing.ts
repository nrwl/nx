import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ANALYTICS_INPUTS_ENV,
  resolveAnalyticsInputs,
} from '../../../analytics/analytics-inputs';
import { workspaceDataDirectory } from '../../../utils/cache-directory';
import {
  REPO_KEY_ENV,
  repoKeyForTracedWorker,
} from '../../../utils/workspace-id';
import { workspaceRoot } from '../../../utils/workspace-root';
import { readNxJson } from '../../../config/nx-json';
import { isAnalyticsEnabled } from '../../../utils/analytics-enabled';
import { hostValue, PACKAGE_MANAGER_ENV } from '../../../utils/host-value';
import { logger } from '../../../utils/logger';
import { TRACE_LOG_HEADER } from './traced-call';
import {
  detectPackageManager,
  getPackageManagerVersion,
  type PackageManager,
} from '../../../utils/package-manager';
import { NX_USER_TMP_DIR } from '../../../utils/nx-tmp-dir';
import { isErrnoException } from '../../../utils/is-errno-exception';
import {
  ensureOwnedPrivateDir,
  ensureSafeSharedRoot,
} from '../../../utils/owned-private-dir';

/**
 * Records which files an isolated plugin worker, and every process it starts,
 * opens for reading and which directories they list. The tracer is a library
 * injected into the process tree: `LD_PRELOAD` on Linux, under a launcher that
 * adds a seccomp filter for what bypasses libc; `DYLD_INSERT_LIBRARIES` on
 * macOS; and a launcher that injects a DLL on Windows. Each traced process
 * appends one line per event to the worker's log. Sources are in
 * `src/native/fstrace`, built by `scripts/build-fstrace-shim.mjs` into the
 * platform packages.
 */

export interface WorkerCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface TracedWorkerCommand extends WorkerCommand {
  logPath: string;
}

const nativeDir = join(__dirname, '../../../native');
const LINUX_LAUNCHER = 'fstrace-linux';

/** Directory the worker logs live in. */
export const READ_LOG_DIR = join(workspaceDataDirectory, 'plugin-reads');

function windowsArch(): string | null {
  return (
    { arm64: 'arm64', x64: 'x64', ia32: 'x86' }[process.arch as string] ?? null
  );
}

function tracerFileName(): string | null {
  switch (process.platform) {
    case 'darwin':
      return 'fstrace.darwin.dylib';
    case 'linux':
      // The launcher's seccomp filter exists only for these.
      return process.arch === 'x64' || process.arch === 'arm64'
        ? 'fstrace.linux.so'
        : null;
    case 'win32': {
      const arch = windowsArch();
      return arch ? `fstrace-${arch}.exe` : null;
    }
    default:
      return null;
  }
}

/** The platform package that ships a tracer for this process. */
function tracerPackage(): string | null {
  switch (process.platform) {
    case 'darwin':
      return `@nx/nx-darwin-${process.arch}`;
    case 'linux':
      return `@nx/nx-linux-${process.arch}-${isMusl() ? 'musl' : 'gnu'}`;
    case 'win32':
      return `@nx/nx-win32-${process.arch}-msvc`;
    default:
      return null;
  }
}

// How native-bindings.js decides, without its child-process fallback.
function isMusl(): boolean {
  try {
    return readFileSync('/usr/bin/ldd', 'utf-8').includes('musl');
  } catch {
    // Skips the network lookups that make a report slow.
    (process.report as { excludeNetwork?: boolean }).excludeNetwork = true;
    const report = process.report.getReport() as {
      header?: { glibcVersionRuntime?: string };
    };
    return !report.header?.glibcVersionRuntime;
  }
}

/**
 * Whether the loader would preload `tracer` and nothing else. glibc splits
 * LD_PRELOAD on whitespace and colons and expands `$ORIGIN`-style tokens in
 * it. dyld splits DYLD_INSERT_LIBRARIES on colons.
 */
export function isPreloadSafe(
  tracer: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  switch (platform) {
    case 'win32':
      return true;
    case 'darwin':
      return !tracer.includes(':');
    default:
      return !/[\s:$]/.test(tracer);
  }
}

let tracerPath: string | null | undefined;

/** The tracer for this platform: next to a local native build, else in the platform package. */
export function findTracer(): string | null {
  if (tracerPath !== undefined) {
    return tracerPath;
  }
  tracerPath = null;
  const file = tracerFileName();
  if (!file) {
    return tracerPath;
  }
  const candidates = [join(nativeDir, file)];
  const pkg = tracerPackage();
  if (pkg) {
    try {
      candidates.push(
        join(dirname(require.resolve(`${pkg}/package.json`)), file)
      );
    } catch {
      // Not installed for this platform variant.
    }
  }
  const complete = candidates.filter(isComplete);
  tracerPath = complete.find((tracer) => isPreloadSafe(tracer)) ?? null;
  if (!tracerPath && complete.length) {
    logger.verbose(
      `[read-tracing] not tracing plugin workers: the tracer path ${complete[0]} contains a character the dynamic loader splits on or expands`
    );
  }
  return tracerPath;
}

/** Linux also needs the launcher next to the shim, and it must be executable. */
function isComplete(tracer: string): boolean {
  if (!existsSync(tracer)) {
    return false;
  }
  if (process.platform !== 'linux') {
    return true;
  }
  try {
    accessSync(join(dirname(tracer), LINUX_LAUNCHER), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Opt-in with `NX_PLUGIN_CACHE=true` while the cache is dogfooded. */
export function isReadTracingEnabled(): boolean {
  return (
    process.env.NX_PLUGIN_CACHE === 'true' &&
    process.env.NX_CACHE_PROJECT_GRAPH !== 'false' &&
    findTracer() !== null
  );
}

/**
 * Owner-only directory for ad-hoc re-signed copies of binaries dyld strips
 * `DYLD_INSERT_LIBRARIES` for, or `null` when it cannot be established, in
 * which case tracing stops at those binaries and the run reports itself
 * incomplete. Traced processes execute what is in here, so it is held to the
 * native file cache's bar. One directory per kernel release, so an OS update
 * starts clean.
 */
export function ensureSipCopyDir(): string | null {
  const root = join(NX_USER_TMP_DIR, 'sip-copies');
  const userRoot = dirname(root);
  if (ensureSafeSharedRoot(dirname(userRoot)).status !== 'ok') {
    return null;
  }
  const releaseDir = join(root, release());
  for (const dir of [userRoot, root, releaseDir]) {
    if (ensureOwnedPrivateDir(dir).status !== 'ok') {
      return null;
    }
  }
  return releaseDir;
}

/** Quotes one argument the way `CommandLineToArgvW` reads it back. */
export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) {
    return arg;
  }
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    out += '\\'.repeat(ch === '"' ? backslashes * 2 + 1 : backslashes) + ch;
    backslashes = 0;
  }
  return out + '\\'.repeat(backslashes * 2) + '"';
}

/**
 * Rewrites a worker spawn so its process tree is traced into a fresh log, or
 * returns `null` when tracing is unavailable and the worker runs as before.
 */
export function traceWorkerCommand(
  worker: WorkerCommand,
  id: string
): TracedWorkerCommand | null {
  const tracer = isReadTracingEnabled() ? findTracer() : null;
  if (!tracer) {
    return null;
  }
  const logPath = join(READ_LOG_DIR, `${id}.log`);
  try {
    mkdirSync(READ_LOG_DIR, { recursive: true });
    removeStaleReadLogs();
    // The Linux and macOS tracers append to the log and never create it.
    writeFileSync(logPath, TRACE_LOG_HEADER);
  } catch (e) {
    logger.verbose(
      `[read-tracing] not tracing the plugin worker: could not create ${logPath}: ${e}`
    );
    return null;
  }

  const env: NodeJS.ProcessEnv = { ...worker.env, FSTRACE_OUT: logPath };

  switch (process.platform) {
    case 'linux':
      env.LD_PRELOAD = [tracer, worker.env.LD_PRELOAD]
        .filter(Boolean)
        .join(' ');
      return {
        command: join(dirname(tracer), LINUX_LAUNCHER),
        args: ['trace', logPath, worker.command, ...worker.args],
        env,
        logPath,
      };
    case 'darwin': {
      env.DYLD_INSERT_LIBRARIES = [tracer, worker.env.DYLD_INSERT_LIBRARIES]
        .filter(Boolean)
        .join(':');
      // The worker opens the log when the host is about to read it.
      env.FSTRACE_BUFFER = '1';
      const sipDir = ensureSipCopyDir();
      if (sipDir) {
        env.FSTRACE_SIP_DIR = sipDir;
      }
      return { ...worker, env, logPath };
    }
    case 'win32':
      return {
        command: tracer,
        args: [
          'trace',
          logPath,
          [worker.command, ...worker.args].map(quoteWindowsArg).join(' '),
        ],
        env,
        logPath,
      };
    default:
      return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return isErrnoException(e) && e.code === 'EPERM';
  }
}

let staleLogsRemoved = false;

/**
 * Logs are named after the host's pid, as worker socket ids are, so a log
 * whose host is gone belongs to a worker that was never shut down cleanly.
 */
export function removeStaleReadLogs(): void {
  if (staleLogsRemoved) {
    return;
  }
  staleLogsRemoved = true;
  for (const name of readdirSync(READ_LOG_DIR)) {
    const pid = Number(name.split('-')[0]);
    if (pid && pid !== process.pid && !isAlive(pid)) {
      rmSync(join(READ_LOG_DIR, name), { force: true });
    }
  }
}

let hostPm: { name: PackageManager; version: string } | null | undefined;

/** The workspace's package manager and its version, resolved once per host. */
export function hostPackageManager(): {
  name: PackageManager;
  version: string;
} | null {
  if (hostPm === undefined) {
    try {
      const name = detectPackageManager(workspaceRoot);
      hostPm = { name, version: getPackageManagerVersion(name, workspaceRoot) };
    } catch {
      hostPm = null;
    }
  }
  return hostPm;
}

let hostValues: Promise<Record<string, string>> | undefined;

/**
 * Values a traced worker would otherwise start processes to read, resolved
 * once per host. The repo key and machine id do not depend on nx.json. The
 * package manager can come from its `cli.packageManager`, so after that changes
 * a worker reports the old one until the daemon restarts.
 */
export function hostValuesForTracedWorker(): Promise<Record<string, string>> {
  hostValues ??= (async () => {
    const env: Record<string, string> = {};
    try {
      env[REPO_KEY_ENV] = repoKeyForTracedWorker(workspaceRoot);
    } catch {}
    const packageManager = hostPackageManager();
    if (packageManager) {
      env[PACKAGE_MANAGER_ENV] = hostValue(workspaceRoot, packageManager);
    }
    try {
      if (packageManager && isAnalyticsEnabled(readNxJson(workspaceRoot))) {
        env[ANALYTICS_INPUTS_ENV] = JSON.stringify(
          await resolveAnalyticsInputs(packageManager)
        );
      }
    } catch {}
    return env;
  })();
  return hostValues;
}

export function removeReadLog(logPath: string): void {
  rmSync(logPath, { force: true });
}
