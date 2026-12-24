import { CreateNodesResultArray, CreateNodes, hashArray } from '@nx/devkit';
import { hashObject, hashWithWorkspaceContext } from '@nx/devkit/internal';
import { relative } from 'path';
import { nxVersion } from '../utils/versions';
import { DEFAULT_OPTIONS, MavenPluginOptions } from './types';
import { isAnalysisCurrent, runMavenAnalysis } from './maven-analyzer';
import {
  getCachePath,
  readMavenCache,
  setCurrentMavenData,
  writeMavenCache,
} from './maven-data-cache';

// The workspace files the analyzer reads. Poms can have any name when referenced
// by `<relativePath>` or `<module>`, and test classes are discovered from Java
// sources in configurable directories.
const ANALYSIS_INPUTS = [
  '**/*.xml',
  '**/*.java',
  '.mvn/**/*',
  'mvnw',
  'mvnw.cmd',
];

/**
 * Maven plugin that analyzes Maven projects and returns configurations
 */
export const createNodes: CreateNodes<MavenPluginOptions> = [
  '**/pom.xml',
  async (configFiles, options, context): Promise<CreateNodesResultArray> => {
    const opts: MavenPluginOptions = {
      ...DEFAULT_OPTIONS,
      ...options,
    };

    // Check for verbose logging from multiple sources
    const isVerbose = opts.verbose || process.env.NX_VERBOSE_LOGGING === 'true';

    if (isVerbose) {
      console.error(
        `Maven plugin running in verbose mode (NX_VERBOSE_LOGGING=${process.env.NX_VERBOSE_LOGGING})`
      );
    }

    // Only process if we have the root pom.xml in the workspace root
    const rootPomExists = configFiles.some((file) => file === 'pom.xml');
    if (!rootPomExists) {
      return [];
    }

    // Get cache path based on options
    const optionsHash = hashObject(opts);
    const cachePath = getCachePath(context.workspaceRoot, optionsHash);
    const mavenCache = readMavenCache(cachePath);

    const hash = hashArray([
      await hashWithWorkspaceContext(context.workspaceRoot, ANALYSIS_INPUTS),
      optionsHash,
      nxVersion,
    ]);

    try {
      // Asking the plugin for its output runs the analysis. The daemon logs
      // verbosely all the time, so that alone does not.
      let mavenData = opts.verbose ? null : mavenCache.get(hash);

      // If no cached data or cache is stale, run fresh Maven analysis
      if (!mavenData || !isAnalysisCurrent(mavenData)) {
        try {
          mavenData = await runMavenAnalysis(context.workspaceRoot, {
            ...opts,
            verbose: isVerbose,
          });
        } catch (e) {
          if (
            e instanceof Error &&
            e.message === 'Maven analysis was cancelled'
          ) {
            // Cancelled by a newer createNodes call — silently return empty
            return [];
          }
          throw e;
        }
        // Cache the results with the hash
        mavenCache.set(hash, mavenData);
      }

      // Store in module-level variable for createDependencies to use
      setCurrentMavenData(mavenData);

      // Return createNodesResults (atomization now handled in Kotlin)
      return mavenData.createNodesResults.map(
        ([configFile, createNodesResult]) => {
          return [
            relative(context.workspaceRoot, configFile),
            createNodesResult,
          ];
        }
      );
    } finally {
      writeMavenCache(cachePath, mavenCache);
    }
  },
];
