import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Marks calls as `traced` does, and keeps a child reading across both of them.
const WORKER = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [file, childFile, missing] = process.argv.slice(2);
const log = process.env.FSTRACE_OUT;
let calls = 0;
const child = spawn(process.execPath, ['-e', \`
  process.stdin.on('data', () => {
    for (let i = 0; i < 5; i++) require('node:fs').readFileSync(process.argv[1]);
    process.stdout.write('x');
  });
\`, childFile], { stdio: ['pipe', 'pipe', 'inherit'] });
(async () => {
  for (const id of ['first', 'second']) {
    fs.appendFileSync(log, '!begin ' + id + '\\n');
    const fd = fs.openSync(log, fs.constants.O_WRONLY);
    fs.writeSync(fd, String(++calls).padStart(8, '0'), 8);
    fs.closeSync(fd);
    for (let i = 0; i < 5; i++) {
      fs.readFileSync(file);
      fs.existsSync(missing);
    }
    await new Promise((done) => {
      child.stdout.once('data', done);
      child.stdin.write('x');
    });
    fs.appendFileSync(log, '!end ' + id + '\\n');
  }
  child.stdin.end();
  child.kill();
})();
`;

describe('the file-read tracer', () => {
  const saved = process.env.NX_PLUGIN_CACHE;
  let dir: string;

  beforeEach(() => {
    vi.resetModules();
    process.env.NX_PLUGIN_CACHE = 'true';
    dir = mkdtempSync(join(tmpdir(), 'tracer-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.NX_PLUGIN_CACHE;
    else process.env.NX_PLUGIN_CACHE = saved;
  });

  it('should log a path once per process in each call', async (context) => {
    const { removeReadLog, traceWorkerCommand } =
      await import('./read-tracing');
    const worker = join(dir, 'worker.js');
    const file = join(dir, 'read.txt');
    const childFile = join(dir, 'child.txt');
    const missing = join(dir, 'missing.txt');
    writeFileSync(worker, WORKER);
    writeFileSync(file, '');
    writeFileSync(childFile, '');
    const traced = traceWorkerCommand(
      {
        command: process.execPath,
        args: [worker, file, childFile, missing],
        env: { ...process.env },
      },
      `${process.pid}-tracer-spec`
    );
    // The tracer is built with the native module, which not every checkout has.
    if (!traced) return context.skip();

    let log: string;
    try {
      execFileSync(traced.command, traced.args, { env: traced.env });
      log = readFileSync(traced.logPath, 'utf8');
    } finally {
      removeReadLog(traced.logPath);
    }

    for (const id of ['first', 'second']) {
      const call = log
        .split(`!begin ${id}\n`)[1]
        .split(`!end ${id}\n`)[0]
        .split(/\r?\n/);
      const count = (line: string) =>
        call.filter((l) => l.toLowerCase() === line.toLowerCase()).length;
      expect([id, count(file), count(childFile)]).toEqual([id, 1, 1]);
      expect([id, count(`!probe ${missing}`)]).toEqual([id, 1]);
    }
  });
});
