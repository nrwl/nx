import { joinPathFragments, logger, names, Tree } from '@nx/devkit';
import {
  determineProjectNameAndRootOptions,
  ensureRootProjectName,
} from '@nx/devkit/internal';
import { isUsingTsSolutionSetup, normalizeLinterOption } from '@nx/js/internal';
import { satisfies } from 'semver';
import { Schema } from '../schema';
import { NormalizedSchema } from './normalized-schema';

export async function normalizeOptions(
  host: Tree,
  options: Schema
): Promise<NormalizedSchema> {
  await ensureRootProjectName(options, 'application');
  const {
    projectName,
    projectRoot: appProjectRoot,
    importPath,
  } = await determineProjectNameAndRootOptions(host, {
    name: options.name,
    projectType: 'application',
    directory: options.directory,
    rootProject: options.rootProject,
  });
  options.rootProject = appProjectRoot === '.';

  const parsedTags = options.tags
    ? options.tags.split(',').map((s) => s.trim())
    : [];

  const isUsingTsSolutionConfig = isUsingTsSolutionSetup(host);
  // Legacy workspaces resolve imports through tsconfig paths, which tsc does not
  // rewrite in emitted JS; rolldown bundles them instead. Fastify autoloads
  // plugins/ and routes/ from disk, so it needs unbundled output. Nest stays on
  // webpack unless asked.
  options.bundler ??=
    options.framework === 'nest'
      ? 'webpack'
      : isUsingTsSolutionConfig
        ? 'tsc'
        : options.framework === 'fastify'
          ? 'esbuild'
          : 'rolldown';
  if (options.bundler === 'tsc' && !isUsingTsSolutionConfig) {
    throw new Error(
      `The "tsc" bundler requires a TypeScript solution workspace (project references). This workspace uses tsconfig path aliases, which tsc does not rewrite in emitted JavaScript. Use "--bundler=rolldown" or "--bundler=esbuild" instead.`
    );
  }
  if (
    options.framework === 'nest' &&
    options.bundler !== 'webpack' &&
    options.bundler !== 'rolldown'
  ) {
    // esbuild does not emit the `design:paramtypes` that Nest injection reads,
    // and tsc is not verified with Nest. Falling back keeps existing commands working.
    logger.warn(
      `The "${options.bundler}" bundler does not support the "nest" framework. Using "webpack" instead.`
    );
    options.bundler = 'webpack';
  }
  if (options.bundler === 'rolldown' && options.framework === 'fastify') {
    // The fastify template autoloads plugins/ and routes/ from disk at runtime,
    // which a single-file bundle does not emit.
    throw new Error(
      `The "rolldown" bundler does not support the "fastify" framework. Use "--bundler=tsc" or "--bundler=esbuild" instead.`
    );
  }
  const swcJest = options.swcJest ?? isUsingTsSolutionConfig;
  const serveRuntime = getServeRuntime(options, isUsingTsSolutionConfig);

  // Jest loads the app's ESM sources as CommonJS.
  const unitTestRunner =
    options.unitTestRunner ?? (serveRuntime === 'node' ? 'vitest' : 'jest');

  const appProjectName =
    !isUsingTsSolutionConfig || options.name ? projectName : importPath;
  const useProjectJson = options.useProjectJson ?? !isUsingTsSolutionConfig;

  return {
    ...options,
    bundler: options.bundler,
    name: appProjectName,
    frontendProject: options.frontendProject
      ? names(options.frontendProject).fileName
      : undefined,
    appProjectRoot,
    importPath,
    parsedTags,
    linter: await normalizeLinterOption(host, options.linter),
    unitTestRunner,
    e2eTestRunner:
      options.e2eTestRunner ??
      (unitTestRunner === 'vitest' ? 'vitest' : 'jest'),
    rootProject: options.rootProject ?? false,
    port: options.port ?? 3000,
    buildTargetName: 'build',
    serveRuntime,
    outputPath: isUsingTsSolutionConfig
      ? joinPathFragments(appProjectRoot, 'dist')
      : joinPathFragments(
          'dist',
          options.rootProject ? appProjectName : appProjectRoot
        ),
    isUsingTsSolutionConfig,
    swcJest,
    useProjectJson,
  };
}

function getServeRuntime(
  options: Schema,
  isUsingTsSolutionConfig: boolean
): NormalizedSchema['serveRuntime'] {
  // Webpack apps keep the explicit @nx/js:node serve.
  if (options.bundler === 'webpack') {
    return undefined;
  }
  // Node runs TypeScript natively but does not resolve tsconfig path aliases.
  // Its ESM sources import `./x.ts`, which only tsc and rolldown rewrite on build,
  // Jest loads ESM sources as CommonJS, so `--js` and jest apps stay CommonJS on tsx.
  if (
    !isUsingTsSolutionConfig ||
    (options.bundler !== 'tsc' && options.bundler !== 'rolldown') ||
    options.js ||
    options.unitTestRunner === 'jest'
  ) {
    return 'tsx';
  }
  if (!satisfies(process.versions.node, '^22.18.0 || >=23.6.0')) {
    logger.warn(
      `Node.js ${process.versions.node} cannot run TypeScript natively, so "serve" uses tsx. Use Node.js 22.18 or later to serve with node.`
    );
    return 'tsx';
  }
  return 'node';
}
