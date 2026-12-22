//@ts-check
// Copies each platform's `nx` binary from the publish workflow's artifacts into
// the native package that ships its binding.
const { chmodSync, copyFileSync, existsSync, readdirSync } = require('fs');
const { join } = require('path');

const artifacts = readdirSync('artifacts', { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join('artifacts', entry.name));

for (const platform of readdirSync('packages/nx/native-packages')) {
  const artifact = artifacts.find((dir) =>
    existsSync(join(dir, `nx.${platform}.node`))
  );
  if (!artifact) {
    throw new Error(`No artifact holds nx.${platform}.node`);
  }
  const binary = platform.startsWith('win32-') ? 'nx.exe' : 'nx';
  const to = join('dist', 'packages', platform, binary);
  copyFileSync(join(artifact, binary), to);
  // Artifact uploads drop the executable bit.
  chmodSync(to, 0o755);
  console.log(join(artifact, binary), '=>', to);
}
