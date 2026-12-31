import { join } from 'path';
import { MavenAnalysisData } from './types';
import {
  PluginCache,
  workspaceDataDirectoryForWorkspace,
} from '@nx/devkit/internal';

/**
 * Read the Maven targets cache from disk
 */
export function readMavenCache(
  cachePath: string
): PluginCache<MavenAnalysisData> {
  return new PluginCache<MavenAnalysisData>(cachePath);
}

/**
 * Write the Maven targets cache to disk
 */
export function writeMavenCache(
  cachePath: string,
  cache: PluginCache<MavenAnalysisData>
): void {
  cache.writeToDisk();
}

/**
 * Get the cache path for a given options hash
 */
export function getCachePath(
  workspaceRoot: string,
  optionsHash: string
): string {
  return join(
    workspaceDataDirectoryForWorkspace(workspaceRoot),
    `maven-${optionsHash}.hash`
  );
}

/**
 * Module-level variable to pass Maven analysis data from createNodes to createDependencies
 * without relying on hash matching (which can differ when projects use <includes>/<excludes>).
 */
let currentMavenData: MavenAnalysisData | null = null;

export function setCurrentMavenData(data: MavenAnalysisData): void {
  currentMavenData = data;
}

export function getCurrentMavenData(): MavenAnalysisData | null {
  return currentMavenData;
}
