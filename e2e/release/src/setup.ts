import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { basename, join } from 'node:path';

// Release snapshots assert CLI output, not GitHub's workflow-command wrappers.
// Log grouping remains covered by the core output tests and other e2e suites.
process.env.NX_SKIP_LOG_GROUPING = 'true';

// Nightlies enable verbose logging globally, but these snapshots describe the
// default CLI output. Individual cases still opt in with an explicit --verbose.
process.env.NX_E2E_VERBOSE_LOGGING = 'false';
process.env.NX_VERBOSE_LOGGING = 'false';

// Temporary CI probe, never merge: the Node processes the suite starts with its
// env (nx clients, daemon, plugin workers, pnpm) append records to a file in a
// private directory, printed between NXPROBE markers after the file's tests.
// Command output stays the same apart from the one exception the probe names,
// and any probe failure leaves it switched off.
// The sorted test files take turns at nx's compile cache: 'shared' leaves it
// as it is, 'private' gives the file's nx processes a directory of their own
// and 'off' turns it off.
const COMPILE_CACHE_ARMS = ['shared', 'private', 'shared', 'private', 'off'];
let probeFile: string | undefined;
try {
  // Global setup creates it on CI only, and teardown removes it.
  const runDirectory = process.env.NX_E2E_RUN_DIR;
  const preload = join(__dirname, 'first-command-probe.cjs');
  const probePath =
    process.platform === 'win32' ? preload.replaceAll('\\', '/') : preload;
  // NODE_OPTIONS parsing gives quotes and backslashes special meaning: pass only
  // printable ASCII paths without them.
  if (runDirectory && /^[ -~]+$/.test(probePath) && !/["\\]/.test(probePath)) {
    const directory = mkdtempSync(join(runDirectory, 'first-command-probe-'));
    probeFile = join(directory, 'records.ndjson');
    const probeRequire = `--require "${probePath}"`;
    const testFiles = readdirSync(__dirname)
      .filter((name) => name.endsWith('.test.ts'))
      .sort();
    const index = testFiles.indexOf(basename(expect.getState().testPath ?? ''));
    process.env.NX_E2E_FIRST_COMMAND_PROBE_ARM =
      COMPILE_CACHE_ARMS[Math.max(index, 0) % COMPILE_CACHE_ARMS.length];
    process.env.NX_E2E_FIRST_COMMAND_PROBE_FILE = probeFile;
    if (!process.env.NODE_OPTIONS?.includes(probeRequire)) {
      process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, probeRequire]
        .filter(Boolean)
        .join(' ');
    }
  }
} catch {
  probeFile = undefined;
}

const MAX_READ_BYTES = 4_000_000;
const MAX_PRINTED_CHARS = 1_000_000;
// Process, exit and watch records hold the exit-tail evidence, so they are
// printed before samples, marks and measures when not everything fits.
const FIRST_EVENTS: ReadonlySet<unknown> = new Set([
  'copy',
  'dlopen',
  'exit',
  'exited',
  'flushed',
  'reparented',
  'start',
  'watch',
]);
afterAll(() => {
  if (!probeFile) {
    return;
  }
  try {
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
    // A FIFO or symlink put in the file's place can't hang or redirect the read.
    const fd = openSync(
      probeFile,
      constants.O_RDONLY |
        (constants.O_NONBLOCK ?? 0) |
        (constants.O_NOFOLLOW ?? 0)
    );
    let length: number;
    try {
      length = fstatSync(fd).isFile()
        ? readSync(fd, buffer, 0, buffer.length, 0)
        : 0;
    } finally {
      closeSync(fd);
    }
    // Any process with the suite's env can write to the file. GitHub's runner
    // acts on `::command` at a line start and `##[command]` anywhere, and nx can
    // split a long line with stderr output. Re-serialized JSON has '#' and '::'
    // only inside strings, and every printed character is printable ASCII:
    // escapes inside strings decode back to the original text.
    const first: string[] = [];
    const rest: string[] = [];
    for (const line of buffer
      .subarray(0, Math.min(length, MAX_READ_BYTES))
      .toString('utf-8')
      .split('\n')) {
      try {
        const record = JSON.parse(line);
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          continue;
        }
        const text = JSON.stringify(record)
          .replace(/"(?:[^"\\]|\\.)*"/g, (value) =>
            value.replaceAll('#', '\\u0023').replaceAll(':', '\\u003a')
          )
          .replace(
            /[^\x20-\x7e]/g,
            (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
          );
        (FIRST_EVENTS.has(record.event) ? first : rest).push(text);
      } catch {}
    }
    const printed: string[] = [];
    let size = 0;
    let dropped = 0;
    for (const text of [...first, ...rest]) {
      if (size + text.length + 1 > MAX_PRINTED_CHARS) {
        dropped++;
        continue;
      }
      printed.push(text);
      size += text.length + 1;
    }
    const unread = length > MAX_READ_BYTES;
    const testFile = basename(expect.getState().testPath ?? '').replace(
      /[^\w.-]/g,
      '_'
    );
    process.stdout.write(
      `\nNXPROBE-BEGIN ${testFile}\n${printed.join('\n')}${
        dropped > 0 || unread
          ? `\nNXPROBE-TRUNCATED dropped=${dropped}${unread ? ' unread' : ''}`
          : ''
      }\nNXPROBE-END\n`
    );
  } catch {}
});
