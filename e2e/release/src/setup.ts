import { mkdtempSync, readFileSync } from 'node:fs';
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
// Nothing reaches command output, and any probe failure leaves it switched off.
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

const MAX_PRINTED_CHARS = 1_000_000;
afterAll(() => {
  if (!probeFile) {
    return;
  }
  try {
    const records = readFileSync(probeFile, 'utf-8');
    const truncated = records.length > MAX_PRINTED_CHARS;
    // GitHub's runner acts on `##[command]` anywhere in a line. In these JSON
    // lines '#' only occurs inside strings, where its unicode escape decodes back.
    const printed = records
      .slice(0, MAX_PRINTED_CHARS)
      .replaceAll('#', '\\u0023');
    const testFile = basename(expect.getState().testPath ?? '').replace(
      /[^\w.-]/g,
      '_'
    );
    process.stdout.write(
      `\nNXPROBE-BEGIN ${testFile}\n${printed}${
        truncated ? '\nNXPROBE-TRUNCATED' : ''
      }\nNXPROBE-END\n`
    );
  } catch {}
});
