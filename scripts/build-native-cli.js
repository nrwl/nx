//@ts-check
// Builds the `nx` binary (packages/nx/cli) and copies it beside the napi
// binding, where the native daemon client looks for it.
const { spawnSync } = require('child_process');
const { copyFileSync, chmodSync } = require('fs');
const { join } = require('path');

const release = !process.argv.includes('--debug');
const result = spawnSync(
  'cargo',
  ['build', '-p', 'nx_cli', ...(release ? ['--release'] : [])],
  { stdio: 'inherit', windowsHide: true }
);
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const binary = process.platform === 'win32' ? 'nx.exe' : 'nx';
const from = join('dist', 'target', release ? 'release' : 'debug', binary);
const to = join('packages', 'nx', 'src', 'native', binary);
copyFileSync(from, to);
chmodSync(to, 0o755);
console.log(from, '=>', to);
