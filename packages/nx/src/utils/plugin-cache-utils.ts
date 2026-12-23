import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PluginCache as NativePluginCache } from '../native';
import { logger } from './logger';

export interface PluginCache<T> extends NativePluginCache {
  get<V = T>(key: string): V | undefined;
  set(key: string, value: T): void;
}

// napi cannot generate a generic class.
export const PluginCache = NativePluginCache as new <T>(
  cachePath: string
) => PluginCache<T>;

/**
 * Safely writes already-stringified content to a cache file on disk.
 *
 * Strategy:
 * 1. Attempt mkdirSync + writeFileSync
 * 2. On failure: remove existing cache file, log warning, return without throwing
 */
export function safeWriteFileCache(cachePath: string, content: string): void {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, content);
  } catch (e) {
    logger.warn(
      `Failed to write cache at ${cachePath}: ${
        e instanceof Error ? e.message : 'unknown error'
      }. Removing existing cache file.`
    );
    tryRemoveFile(cachePath);
  }
}

// --- Internal helpers ---

function tryRemoveFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Intentionally ignored — best effort
  }
}
