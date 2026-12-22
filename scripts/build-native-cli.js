//@ts-check
// Builds the `nx` binary (packages/nx/cli) and copies it beside the napi
// binding, where the native daemon client looks for it.
const { spawnSync } = require('child_process');
const { copyFileSync, chmodSync } = require('fs');
const { join } = require('path');
const { parseArgs } = require('util');

const { values } = parseArgs({
  options: { debug: { type: 'boolean' }, target: { type: 'string' } },
});
const { debug, target } = values;

const env = { ...process.env };
if (target?.endsWith('-musl')) {
  // .cargo/config.toml links musl dynamically for the .node. A static binary
  // also runs where libgcc_s is not installed, like a bare Alpine image.
  env.RUSTFLAGS = `${env.RUSTFLAGS ?? ''} -C target-feature=+crt-static`.trim();
}

const result = spawnSync(
  'cargo',
  [
    'build',
    '-p',
    'nx_cli',
    ...(debug ? [] : ['--release']),
    ...(target ? ['--target', target] : []),
  ],
  { stdio: 'inherit', windowsHide: true, env }
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const isWindows = target
  ? target.includes('-windows-')
  : process.platform === 'win32';
const binary = isWindows ? 'nx.exe' : 'nx';
const from = join(
  'dist',
  'target',
  target ?? '',
  debug ? 'debug' : 'release',
  binary
);
const to = join('packages', 'nx', 'src', 'native', binary);
copyFileSync(from, to);
chmodSync(to, 0o755);
console.log(from, '=>', to);
