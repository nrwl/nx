#!/usr/bin/env node
// Runs the built CLI on the WASM binding from `nx:build-native-wasm-smoke`.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..');
const nxPackage = join(repoRoot, 'packages/nx');
const loader = join(nxPackage, '.wasm-smoke/nx.wasi.cjs');
for (const required of [loader, join(nxPackage, 'dist/bin/nx.js')]) {
  if (!existsSync(required)) {
    console.error(
      `${required} is missing. Run \`nx check-native-wasm-runtime nx\`.`
    );
    process.exit(1);
  }
}

const workspace = mkdtempSync(join(tmpdir(), 'nx-wasm-smoke-'));
const env = {
  ...process.env,
  NAPI_RS_NATIVE_LIBRARY_PATH: loader,
  NX_CACHE_DIRECTORY: join(workspace, '.nx/cache'),
  NX_DAEMON: 'false',
  NX_NO_CLOUD: 'true',
  NX_TUI: 'false',
};

try {
  check();
  console.log('The CLI runs and caches tasks on the WASM binding.');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

function check() {
  createWorkspace();

  const isWasm = run(process.execPath, [
    '-e',
    // The binding's worker threads keep Node alive, so exit once it is written.
    "process.stdout.write(String(require('nx/src/native').IS_WASM), () => process.exit(0))",
  ]).trim();
  if (isWasm.split('\n').pop() !== 'true') {
    fail(`expected the WASM binding to load, IS_WASM printed:\n${isWasm}`);
  }

  const projects = JSON.parse(
    nx('show', 'projects', '--json').trim().split('\n').pop()
  );
  if (projects.sort().join() !== 'a,b') {
    fail(`expected projects a and b, got ${JSON.stringify(projects)}`);
  }

  nx('run-many', '-t', 'build');
  expectRuns(['a', 'b'], 'the first run');

  nx('run-many', '-t', 'build');
  expectRuns(['a', 'b'], 'a run with nothing changed');

  rmSync(join(workspace, 'dist'), { recursive: true });
  nx('run-many', '-t', 'build');
  expectRuns(['a', 'b'], 'a run after deleting the outputs');
  for (const project of ['a', 'b']) {
    if (!existsSync(join(workspace, 'dist', project, 'out.txt'))) {
      fail(`the cache did not restore dist/${project}/out.txt`);
    }
  }
}

function createWorkspace() {
  write('package.json', { name: 'wasm-smoke', private: true });
  write('nx.json', {});
  write('.gitignore', 'node_modules\ndist\n.nx\nruns.log\n');
  write(
    'tools/build.js',
    [
      "const { appendFileSync, mkdirSync, writeFileSync } = require('fs');",
      'const project = process.argv[2];',
      "appendFileSync('runs.log', project + '\\n');",
      'mkdirSync(`dist/${project}`, { recursive: true });',
      'writeFileSync(`dist/${project}/out.txt`, project);',
    ].join('\n')
  );
  for (const project of ['a', 'b']) {
    write(`libs/${project}/src/index.txt`, project);
    write(`libs/${project}/project.json`, {
      name: project,
      implicitDependencies: project === 'b' ? ['a'] : [],
      targets: {
        build: {
          executor: 'nx:run-commands',
          options: { command: `node tools/build.js ${project}`, cwd: '.' },
          cache: true,
          dependsOn: ['^build'],
          inputs: ['{projectRoot}/**/*'],
          outputs: [`{workspaceRoot}/dist/${project}`],
        },
      },
    });
  }
  mkdirSync(join(workspace, 'node_modules'));
  symlinkSync(nxPackage, join(workspace, 'node_modules/nx'), 'junction');
  run('git', ['init', '-q']);
}

function write(file, content) {
  const path = join(workspace, file);
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : JSON.stringify(content)
  );
}

function expectRuns(expected, when) {
  const runs = readFileSync(join(workspace, 'runs.log'), 'utf-8')
    .split('\n')
    .filter(Boolean);
  if (runs.join() !== expected.join()) {
    fail(
      `after ${when}, expected the tasks of ${expected.join(', ')} to have ` +
        `run once each, but runs.log has: ${runs.join(', ')}`
    );
  }
}

function nx(...args) {
  return run(process.execPath, [
    join(workspace, 'node_modules/nx/dist/bin/nx.js'),
    ...args,
  ]);
}

function run(command, args) {
  try {
    return execFileSync(command, args, {
      cwd: workspace,
      env,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5 * 60_000,
    });
  } catch (e) {
    fail(
      `\`${[command, ...args].join(' ')}\` failed:\n${e.stdout ?? ''}${e.stderr ?? ''}`
    );
  }
}

function fail(message) {
  throw new Error(message);
}
