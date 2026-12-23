import { workspaceRoot } from '@nx/devkit';
import {
  checkFilesExist,
  cleanupProject,
  listFiles,
  newProject,
  readFile,
  removeFile,
  runCLI,
  runCommandUntil,
  tmpProjPath,
  updateFile,
  updateJson,
} from '@nx/e2e-utils';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runOnWasm = (command: string, env: Record<string, string> = {}) =>
  runCLI(command, {
    daemon: false,
    env: { NAPI_RS_FORCE_WASI: 'error', ...env },
  });

describe('nx on the WASM binding', () => {
  beforeAll(() => {
    newProject({ packages: [] });
    installWasmBinding();
  });

  afterAll(() => cleanupProject());

  it('should run tasks and restore them from the cache', () => {
    updateFile(
      'tools/build.js',
      `const { appendFileSync, mkdirSync, writeFileSync } = require('fs');
const project = process.argv[2];
appendFileSync('runs.log', project + '\\n');
mkdirSync('dist/' + project, { recursive: true });
writeFileSync('dist/' + project + '/out.txt', project);`
    );
    for (const project of ['a', 'b']) {
      updateFile(`libs/${project}/src/index.txt`, project);
      updateFile(
        `libs/${project}/project.json`,
        JSON.stringify({
          name: project,
          implicitDependencies: project === 'b' ? ['a'] : [],
          targets: {
            build: {
              command: `node tools/build.js ${project}`,
              cache: true,
              dependsOn: ['^build'],
              inputs: ['{projectRoot}/**/*'],
              outputs: [`{workspaceRoot}/dist/${project}`],
            },
          },
        })
      );
    }

    expect(JSON.parse(runOnWasm('show projects --json'))).toEqual(
      expect.arrayContaining(['a', 'b'])
    );

    runOnWasm('run-many -t build --projects=a,b');
    expect(runs()).toEqual(['a', 'b']);

    runOnWasm('run-many -t build --projects=a,b');
    expect(runs()).toEqual(['a', 'b']);

    removeFile('dist');
    runOnWasm('run-many -t build --projects=a,b');
    expect(runs()).toEqual(['a', 'b']);
    checkFilesExist('dist/a/out.txt', 'dist/b/out.txt');
  });

  it('should hash runtime inputs', () => {
    updateFile(
      'tools/runtime.js',
      `process.stdout.write(require('fs').readFileSync('runtime.txt', 'utf8'));`
    );
    updateFile(
      'tools/count-run.js',
      `require('fs').appendFileSync('runtime-runs.log', 'run\\n');`
    );
    updateFile(
      'libs/runtime/project.json',
      JSON.stringify({
        name: 'runtime',
        targets: {
          build: {
            command: 'node tools/count-run.js',
            cache: true,
            inputs: [{ runtime: 'node tools/runtime.js' }],
          },
        },
      })
    );
    const runtimeRuns = () =>
      readFile('runtime-runs.log').split('\n').filter(Boolean).length;

    updateFile('runtime.txt', 'one');
    runOnWasm('build runtime');
    runOnWasm('build runtime');
    expect(runtimeRuns()).toBe(1);

    updateFile('runtime.txt', 'two');
    runOnWasm('build runtime');
    expect(runtimeRuns()).toBe(2);
  });

  it('should warn about a task that failed and then passed', () => {
    updateFile(
      'tools/flaky.js',
      `const { appendFileSync, existsSync } = require('fs');
const ranBefore = existsSync('flaky-runs.log');
appendFileSync('flaky-runs.log', 'run\\n');
process.exit(ranBefore ? 0 : 1);`
    );
    updateFile(
      'libs/flaky/project.json',
      JSON.stringify({
        name: 'flaky',
        targets: {
          test: {
            command: 'node tools/flaky.js',
            cache: true,
            inputs: ['{projectRoot}/**/*'],
          },
        },
      })
    );

    const onWasm = { daemon: false, env: { NAPI_RS_FORCE_WASI: 'error' } };
    runCLI('test flaky', { ...onWasm, silenceError: true });
    expect(runCLI.lastExitCode).toBe(1);

    // Nx prints warnings to stderr.
    expect(runCLI('test flaky', { ...onWasm, redirectStderr: true })).toContain(
      'Nx detected a flaky task'
    );
    const csvHistory = tmpProjPath('.nx/workspace-data/task-history.csv');
    expect(existsSync(csvHistory)).toBe(false);
  });

  describe('with a database lock in the way', () => {
    let lock: string;

    beforeAll(() => {
      const db = listFiles('.nx/workspace-data').find((file) =>
        /-wasm-v\d+\.db$/.test(file)
      );
      expect(db).toBeDefined();
      // SQLite's WASI build locks with a directory, which outlives a killed process.
      lock = tmpProjPath(`.nx/workspace-data/${db}.lock`);
    });

    it('should remove it at once when the process that took it has exited', () => {
      const exited = spawnSync(process.execPath, ['-e', '']).pid;
      mkdirSync(lock);
      writeFileSync(join(lock, `${exited}`), '');

      runOnWasm('run-many -t build --projects=a,b');
      expect(existsSync(lock)).toBe(false);
    });

    it('should wait for it while the process that took it runs', async () => {
      const owner = spawn(process.execPath, [
        '-e',
        'setInterval(() => {}, 1000)',
      ]);
      mkdirSync(lock);
      writeFileSync(join(lock, `${owner.pid}`), '');
      try {
        const run = await runCommandUntil(
          'run-many -t build --projects=a,b',
          (output) => output.includes('Database busy'),
          {
            env: {
              NX_DAEMON: 'false',
              NAPI_RS_FORCE_WASI: 'error',
              NX_NATIVE_LOGGING: 'nx::native::db=trace',
            },
            timeout: 120_000,
          }
        );
        const exitCode = new Promise((resolve) => run.on('close', resolve));
        expect(existsSync(lock)).toBe(true);

        const elevenMinutesAgo = new Date(Date.now() - 11 * 60_000);
        utimesSync(lock, elevenMinutesAgo, elevenMinutesAgo);
        expect(await exitCode).toBe(0);
        expect(existsSync(lock)).toBe(false);
      } finally {
        owner.kill();
      }
    });
  });

  it('should release a task waiting on a ready signal', () => {
    updateFile(
      'tools/serve.js',
      `const { emitReadySignal } = require('nx/src/devkit-exports');
setTimeout(() => console.log('SIGNALLED=' + emitReadySignal()), 500);
setInterval(() => {}, 1000);`
    );
    updateFile(
      'libs/server/project.json',
      JSON.stringify({
        name: 'server',
        targets: {
          serve: {
            command: 'node tools/serve.js',
            continuous: true,
            readyWhen: { signal: true, timeout: 30000 },
          },
          check: {
            command: 'node -e "console.log(\'CHECK_RAN\')"',
            dependsOn: [{ target: 'serve', waitFor: 'ready' }],
          },
        },
      })
    );

    // A configured socket dir is checked against the OS temp dir.
    const socketDir = mkdtempSync(join(tmpdir(), 'nx-wasm-'));
    const output = runOnWasm('check server', { NX_SOCKET_DIR: socketDir });
    rmSync(socketDir, { recursive: true, force: true });
    expect(output).toContain('SIGNALLED=true');
    expect(output).toContain('CHECK_RAN');
  });

  it('should keep plugin cache entries between graph builds', () => {
    updateFile(
      'tools/plugin.js',
      `const { appendFileSync, readFileSync } = require('fs');
const { dirname, join } = require('path');
const { PluginCache } = require('nx/src/devkit-internals');
const { workspaceDataDirectory } = require('nx/src/utils/cache-directory');
exports.createNodes = ['libs/*/cached.json', (files) => {
  const cache = new PluginCache(join(workspaceDataDirectory, 'cached-plugin.hash'));
  const nodes = files.map((file) => {
    const key = readFileSync(file, 'utf8');
    if (!cache.has(key)) {
      appendFileSync('plugin-misses.log', key + '\\n');
      cache.set(key, { metadata: { description: key } });
    }
    const root = dirname(file);
    return [file, { projects: { [root]: { name: 'cached', root, ...cache.get(key) } } }];
  });
  cache.writeToDisk();
  return nodes;
}];`
    );
    updateJson('nx.json', (nxJson) => ({
      ...nxJson,
      plugins: [...(nxJson.plugins ?? []), './tools/plugin.js'],
    }));
    const description = () =>
      JSON.parse(runOnWasm('show project cached --json')).metadata.description;

    updateFile('libs/cached/cached.json', 'one');
    expect(description()).toBe('one');
    updateFile('libs/cached/cached.json', 'two');
    expect(description()).toBe('two');
    updateFile('libs/cached/cached.json', 'one');
    expect(description()).toBe('one');

    const misses = readFile('plugin-misses.log').split('\n').filter(Boolean);
    expect(misses).toEqual(['one', 'two']);
  });
});

/** Puts the binding and its loader where publishing does: the local registry's nx ships neither. */
function installWasmBinding() {
  const nativeDir = join(
    realpathSync(tmpProjPath('node_modules/nx')),
    'dist/src/native'
  );
  // The loader prefers a debug binding, and files may be hard-linked into the
  // package manager's store, so unlink before copying.
  rmSync(join(nativeDir, 'nx.wasm32-wasi.debug.wasm'), { force: true });
  for (const file of [
    'nx.wasi.cjs',
    'wasi-worker.mjs',
    'nx.wasm32-wasi.wasm',
  ]) {
    rmSync(join(nativeDir, file), { force: true });
    copyFileSync(
      join(workspaceRoot, 'dist/nx-wasm-e2e', file),
      join(nativeDir, file)
    );
  }
}

function runs() {
  return readFile('runs.log').split('\n').filter(Boolean);
}
