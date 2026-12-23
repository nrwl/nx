// `napi artifacts` moves only the .node bindings into the platform packages. This copies
// the `nx` binary and the file-read tracer files from the downloaded CI artifacts, and
// fails when one is missing so a platform package is never published without a file it
// lists.
import { chmodSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const [artifactsDir, npmDir] = process.argv.slice(2);
if (!artifactsDir || !npmDir) {
  console.error('usage: copy-native-extras.ts <artifacts dir> <npm dir>');
  process.exit(2);
}

const darwin = ['nx', 'fstrace.darwin.dylib'];
const linux = ['nx', 'fstrace.linux.so', 'fstrace-linux'];
const windows = [
  'nx.exe',
  ...['arm64', 'x64', 'x86'].flatMap((arch) => [
    `fstrace-${arch}.dll`,
    `fstrace-${arch}.exe`,
  ]),
];

// Suffix of the build job's artifact => platform package and the files it ships.
const extras: Record<string, [pkg: string, files: string[]]> = {
  'aarch64-apple-darwin': ['darwin-arm64', darwin],
  'x86_64-apple-darwin': ['darwin-x64', darwin],
  'x86_64-unknown-linux-gnu': ['linux-x64-gnu', linux],
  'x86_64-unknown-linux-musl': ['linux-x64-musl', linux],
  'aarch64-unknown-linux-gnu': ['linux-arm64-gnu', linux],
  'aarch64-unknown-linux-musl': ['linux-arm64-musl', linux],
  'armv7-unknown-linux-gnueabihf': ['linux-arm-gnueabihf', ['nx']],
  freebsd: ['freebsd-x64', ['nx']],
  'x86_64-pc-windows-msvc': ['win32-x64-msvc', windows],
  'aarch64-pc-windows-msvc': ['win32-arm64-msvc', windows],
};

let missing = false;
for (const [artifact, [pkg, files]] of Object.entries(extras)) {
  for (const file of files) {
    const from = join(artifactsDir, `bindings-${artifact}`, file);
    const to = join(npmDir, pkg, file);
    if (!existsSync(from)) {
      console.error(`Missing ${from}, which ${pkg} lists in its files.`);
      missing = true;
      continue;
    }
    copyFileSync(from, to);
    // CI artifacts drop the executable bit.
    if (file === 'nx' || file === 'fstrace-linux') chmodSync(to, 0o755);
    console.log(`${from} => ${to}`);
  }
}
process.exit(missing ? 1 : 0);
