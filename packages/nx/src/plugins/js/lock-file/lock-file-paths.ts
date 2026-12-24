import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import gte = require('semver/functions/gte');
import type { PackageManager } from '../../../utils/package-manager';
import { workspaceRoot } from '../../../utils/workspace-root';
import {
  BUN_LOCK_FILE,
  BUN_TEXT_LOCK_FILE,
  NPM_LOCK_FILE,
  PNPM_LOCK_FILE,
  YARN_LOCK_FILE,
} from './lock-file-names';

// Kept apart from lock-file.ts: plugins ask for a lock file's name on every
// graph build, and must not load the lock file parsers to get it.

export const YARN_LOCK_PATH = join(workspaceRoot, YARN_LOCK_FILE);
export const NPM_LOCK_PATH = join(workspaceRoot, NPM_LOCK_FILE);
export const PNPM_LOCK_PATH = join(workspaceRoot, PNPM_LOCK_FILE);
export const BUN_LOCK_PATH = join(workspaceRoot, BUN_LOCK_FILE);
export const BUN_TEXT_LOCK_PATH = join(workspaceRoot, BUN_TEXT_LOCK_FILE);

export function lockFileExists(packageManager: PackageManager): boolean {
  if (packageManager === 'yarn') {
    return existsSync(YARN_LOCK_PATH);
  }
  if (packageManager === 'pnpm') {
    return existsSync(PNPM_LOCK_PATH);
  }
  if (packageManager === 'npm') {
    return existsSync(NPM_LOCK_PATH);
  }
  if (packageManager === 'bun') {
    return existsSync(BUN_LOCK_PATH) || existsSync(BUN_TEXT_LOCK_PATH);
  }
  throw new Error(
    `Unknown package manager ${packageManager} or lock file missing`
  );
}

/**
 * Returns lock file name based on the detected package manager in the root
 * @param packageManager
 * @returns
 */
export function getLockFileName(packageManager: PackageManager): string {
  if (packageManager === 'yarn') {
    return YARN_LOCK_FILE;
  }
  if (packageManager === 'pnpm') {
    return PNPM_LOCK_FILE;
  }
  if (packageManager === 'npm') {
    return NPM_LOCK_FILE;
  }
  if (packageManager === 'bun') {
    const lockFilePath = getLockFilePath(packageManager);
    return lockFilePath.endsWith(BUN_TEXT_LOCK_FILE)
      ? BUN_TEXT_LOCK_FILE
      : BUN_LOCK_FILE;
  }
  throw new Error(`Unknown package manager: ${packageManager}`);
}

export function getLockFilePath(packageManager: PackageManager): string {
  if (packageManager === 'yarn') {
    return YARN_LOCK_PATH;
  }
  if (packageManager === 'pnpm') {
    return PNPM_LOCK_PATH;
  }
  if (packageManager === 'npm') {
    return NPM_LOCK_PATH;
  }
  if (packageManager === 'bun') {
    try {
      // Check if text format exists first (prefer over binary)
      if (existsSync(BUN_TEXT_LOCK_PATH)) {
        return BUN_TEXT_LOCK_PATH;
      }
      // Fall back to binary format
      if (existsSync(BUN_LOCK_PATH)) {
        return BUN_LOCK_PATH;
      }

      const bunVersion = execSync('bun --version', { windowsHide: true })
        .toString()
        .trim();
      // Version-based fallback
      if (gte(bunVersion, '1.2.0')) {
        return BUN_TEXT_LOCK_PATH;
      }
      return BUN_LOCK_PATH;
    } catch {
      return BUN_LOCK_PATH;
    }
  }
  throw new Error(`Unknown package manager: ${packageManager}`);
}
