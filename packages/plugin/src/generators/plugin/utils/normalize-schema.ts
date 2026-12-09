import type { Tree } from '@nx/devkit/generators';
import {
  determineProjectNameAndRootOptions,
  ensureRootProjectName,
} from '@nx/devkit/internals/generators';
import type { LinterType } from '@nx/js';
import {
  normalizeLinterOption,
  normalizeUnitTestRunnerOption,
  isUsingTsSolutionSetup,
  shouldConfigureTsSolutionSetup,
} from '@nx/js/internal';
import type { Schema } from '../schema';

export interface NormalizedSchema extends Schema {
  projectName: string;
  fileName: string;
  projectRoot: string;
  projectDirectory: string;
  e2eProjectDirectory: string;
  parsedTags: string[];
  importPath: string;
  bundler: 'swc' | 'tsc';
  publishable: boolean;
  unitTestRunner: 'jest' | 'vitest' | 'none';
  linter: LinterType;
  useProjectJson: boolean;
  isTsSolutionSetup: boolean;
}

export async function normalizeOptions(
  host: Tree,
  options: Schema
): Promise<NormalizedSchema> {
  const linter = await normalizeLinterOption(host, options.linter);
  const unitTestRunner = await normalizeUnitTestRunnerOption(
    host,
    options.unitTestRunner,
    ['jest', 'vitest']
  );

  // this helper is called before the jsLibraryGenerator is called, so, if the
  // TS solution setup is not configured, we additionally check if the TS
  // solution setup will be configured by the jsLibraryGenerator
  const isTsSolutionSetup =
    isUsingTsSolutionSetup(host) || shouldConfigureTsSolutionSetup(host);

  await ensureRootProjectName(options, 'library');
  const { projectName, projectRoot, importPath } =
    await determineProjectNameAndRootOptions(host, {
      name: options.name,
      projectType: 'library',
      directory: options.directory,
      importPath: options.importPath,
      rootProject: options.rootProject,
    });
  options.rootProject = projectRoot === '.';

  const projectDirectory = projectRoot;

  const parsedTags = options.tags
    ? options.tags.split(',').map((s) => s.trim())
    : [];

  return {
    ...options,
    bundler: options.compiler ?? 'tsc',
    fileName: projectName,
    projectName: isTsSolutionSetup && !options.name ? importPath : projectName,
    projectRoot,
    projectDirectory,
    e2eProjectDirectory: options.e2eProjectDirectory ?? projectDirectory,
    parsedTags,
    importPath,
    publishable: options.publishable ?? false,
    linter,
    unitTestRunner,
    // We default to generate a project.json file if the new setup is not being used
    useProjectJson: options.useProjectJson ?? !isTsSolutionSetup,
    isTsSolutionSetup,
  };
}
