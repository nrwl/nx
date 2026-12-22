import { createHash } from 'crypto';
import {
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'fs';
import { join } from 'path';
import { ensureSecureNativeFileCacheLocation } from '../../native/native-file-cache-location';
import { resolveInstalledPackage } from '../../utils/installation-directory';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';

/**
 * The `nx` binary for this platform: beside the native binding in a local
 * build, or in the `@nx/nx-<platform>` package nx was installed with.
 */
export function findNxBinary(
  nativeDirectory: string = join(__dirname, '../../native'),
  root: string = workspaceRoot
): string | undefined {
  const binary = locate(nativeDirectory, root);
  return binary && process.platform === 'win32'
    ? copyOutOfNodeModules(binary)
    : binary;
}

function locate(nativeDirectory: string, root: string): string | undefined {
  const name = process.platform === 'win32' ? 'nx.exe' : 'nx';
  const local = join(nativeDirectory, name);
  if (existsSync(local)) {
    return local;
  }

  for (const abi of abis()) {
    try {
      return resolveInstalledPackage(
        `@nx/nx-${process.platform}-${process.arch}${abi}/${name}`,
        [nativeDirectory],
        root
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

/**
 * Windows cannot delete a running executable, so a daemon started from
 * node_modules would make `npm ci` fail.
 */
function copyOutOfNodeModules(binary: string): string {
  const directory = ensureSecureNativeFileCacheLocation();
  if (!directory) {
    return binary;
  }

  const { size, mtimeMs } = statSync(binary);
  const prefix = `${nxVersion}-${hash(binary)}-`;
  const name = `${prefix}${hash(`${size}-${mtimeMs}`)}-nx.exe`;
  const copy = join(directory, name);
  if (existsSync(copy)) {
    return copy;
  }

  const partial = `${copy}.${process.pid}`;
  try {
    copyFileSync(binary, partial);
    renameSync(partial, copy);
    removeOldCopies(directory, prefix, name);
  } catch {
    rmSync(partial, { force: true });
  }
  // Another process can have made the copy first.
  return existsSync(copy) ? copy : binary;
}

function removeOldCopies(directory: string, prefix: string, current: string) {
  for (const file of readdirSync(directory)) {
    if (file.startsWith(prefix) && file.endsWith('.exe') && file !== current) {
      try {
        rmSync(join(directory, file));
      } catch {
        // A daemon still runs it.
      }
    }
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').substring(0, 12);
}
