import { workspaceRoot } from '@nx/devkit';
import {
  checkFilesExist,
  cleanupProject,
  newProject,
  readFile,
  removeFile,
  runCLI,
  tmpProjPath,
  updateFile,
} from '@nx/e2e-utils';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
