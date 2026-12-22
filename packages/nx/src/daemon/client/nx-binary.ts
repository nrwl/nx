import { existsSync } from 'fs';
import { createRequire } from 'module';
import { join } from 'path';

/**
 * The `nx` binary for this platform: beside the native binding in a local
 * build, or in the `@nx/nx-<platform>` package nx was installed with.
 */
export function findNxBinary(
  nativeDirectory: string = join(__dirname, '../../native')
): string | undefined {
  const name = process.platform === 'win32' ? 'nx.exe' : 'nx';
  const local = join(nativeDirectory, name);
  if (existsSync(local)) {
    return local;
  }

  const { resolve } = createRequire(join(nativeDirectory, 'index.js'));
  for (const abi of abis()) {
    try {
      return resolve(
        `@nx/nx-${process.platform}-${process.arch}${abi}/${name}`
      );
    } catch {}
  }
  return undefined;
}

function abis(): string[] {
  switch (process.platform) {
    case 'win32':
      return ['-msvc'];
    case 'linux':
      // Installs can hold both. The musl binary is static, so it runs on glibc too.
      return ['-musl', '-gnu', '-gnueabihf'];
    default:
      return [''];
  }
}
