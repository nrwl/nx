import { fileSignature } from '../utils/file-signature';
import { readJsonFile } from '../utils/fileutils';
import { resolveInstalledNxPackageJson } from '../utils/installed-nx-version';
import { nxVersion } from '../utils/versions';

let installed:
  | { path: string | null; signature: string | null; version: string | null }
  | undefined;

// The daemon asks this every 20ms, so the package.json is read again only
// when it resolves elsewhere or its stat data changes.
export function isNxVersionMismatch(): boolean {
  const path = resolveInstalledNxPackageJson();
  const signature = path ? fileSignature(path) : null;
  if (installed?.path !== path || installed.signature !== signature) {
    installed = { path, signature, version: readVersion(path) };
  }
  return installed.version !== nxVersion;
}

function readVersion(path: string | null): string | null {
  try {
    return path ? (readJsonFile(path).version ?? null) : null;
  } catch {
    return null;
  }
}
