import {
  formatFiles,
  getProjects,
  installPackagesTask,
  readJson,
  readNxJson,
  readProjectConfiguration,
  updateProjectConfiguration,
  writeJson,
  type Tree,
} from '@nx/devkit/generators';
import { logger } from '@nx/devkit/utils';
import { type TargetConfiguration } from '@nx/devkit/workspace';
import { mergeTargetConfigurations } from '@nx/devkit/internals/graph-plugins';
import { readApplicableTargetDefaults } from '@nx/devkit/internals/generators';
import { dirname, join } from 'node:path/posix';
import { assertSupportedAngularVersion } from '../../utils/assert-supported-angular-version';
import { allTargetOptions } from '../../utils/targets';
import { setupSsr } from '../setup-ssr/setup-ssr';
import { validateProject } from '../utils/validations';
import type { GeneratorOptions } from './schema';

const executorsToConvert = new Map<string, 'webpack' | 'esbuild'>([
  ['@angular-devkit/build-angular:browser', 'webpack'],
  ['@angular-devkit/build-angular:browser-esbuild', 'esbuild'],
  ['@nx/angular:webpack-browser', 'webpack'],
  ['@nx/angular:browser-esbuild', 'esbuild'],
]);
const serverTargetExecutors = new Set([
  '@angular-devkit/build-angular:server',
  '@nx/angular:webpack-server',
]);
const redundantExecutors = new Set([
  '@angular-devkit/build-angular:server',
  '@angular-devkit/build-angular:prerender',
  '@angular-devkit/build-angular:app-shell',
  '@angular-devkit/build-angular:ssr-dev-server',
  '@nx/angular:webpack-server',
]);

export async function convertToApplicationExecutor(
  tree: Tree,
  options: GeneratorOptions
) {
  assertSupportedAngularVersion(tree);
  let didAnySucceed = false;
  if (options.project) {
    validateProject(tree, options.project);
    didAnySucceed = await convertProjectTargets(tree, options.project, true);
  } else {
    const projects = getProjects(tree);
    for (const [projectName] of projects) {
      logger.info(`Converting project "${projectName}"...`);
      const success = await convertProjectTargets(tree, projectName);

      if (success) {
        logger.info(`Project "${projectName}" converted successfully.`);
      } else {
        logger.info(
          `Project "${projectName}" could not be converted. See above for more information.`
        );
      }
      logger.info('');
      didAnySucceed = didAnySucceed || success;
    }
  }

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  return didAnySucceed ? () => installPackagesTask(tree) : () => {};
}

async function convertProjectTargets(
  tree: Tree,
  projectName: string,
  isProvidedProject = false
): Promise<boolean> {
  function warnIfProvided(message: string): void {
    if (isProvidedProject) {
      logger.warn(message);
    }
  }

  let project = readProjectConfiguration(tree, projectName);
  if (project.projectType !== 'application') {
    warnIfProvided(
      `The provided project "${projectName}" is not an application. Skipping conversion.`
    );
    return false;
  }

  if (!project.targets) {
    throw new Error(`The project "${projectName}" has no targets.`);
  }
  const { buildTargetName, serverTargetName } = getTargetsToConvert(
    project.targets
  );
  if (!buildTargetName) {
    warnIfProvided(
      `The provided project "${projectName}" does not have any targets using on of the ` +
        `'@angular-devkit/build-angular:browser', '@angular-devkit/build-angular:browser-esbuild', ` +
        `'@nx/angular:browser' and '@nx/angular:browser-esbuild' executors. Skipping conversion.`
    );
    return false;
  }

  const buildTarget = project.targets[buildTargetName];
  const useNxExecutor = buildTarget.executor?.startsWith('@nx/angular:');
  let newExecutor: string;
  if (useNxExecutor) {
    newExecutor = '@nx/angular:application';
  } else {
    newExecutor = '@angular/build:application';
  }

  const nxJsonTargetDefaults = readNxJson(tree)?.targetDefaults;
  // Target defaults keyed by the old executor stop applying after the
  // conversion, so read the service worker options the old target ran with.
  const targetDefaults = readApplicableTargetDefaults(
    buildTargetName,
    buildTarget.executor,
    nxJsonTargetDefaults,
    projectName,
    { name: projectName, type: 'app', data: project }
  );
  const newTargetDefaults = readApplicableTargetDefaults(
    buildTargetName,
    newExecutor,
    nxJsonTargetDefaults,
    projectName,
    { name: projectName, type: 'app', data: project }
  );
  const effectiveBuildTarget = targetDefaults
    ? mergeTargetConfigurations(buildTarget, targetDefaults)
    : buildTarget;
  const browserBuilder = executorsToConvert.get(buildTarget.executor ?? '');
  buildTarget.executor = newExecutor;

  if (buildTarget.outputs) {
    buildTarget.outputs = buildTarget.outputs.map((output) =>
      output === '{options.outputPath}' ? '{options.outputPath.base}' : output
    );
  }

  const baseServiceWorker = effectiveBuildTarget.options?.['serviceWorker'];
  const baseNgswConfigPath = effectiveBuildTarget.options?.['ngswConfigPath'];
  for (const [configurationName, options] of allTargetOptions(buildTarget)) {
    const { serviceWorker, ngswConfigPath } =
      (configurationName === undefined
        ? effectiveBuildTarget.options
        : effectiveBuildTarget.configurations?.[configurationName]) ?? options;
    // Defaults alone never enable it. A configuration only they declare can
    // disappear with the old executor, and its fallback would then build one.
    const declaresServiceWorker =
      options['serviceWorker'] !== undefined ||
      options['ngswConfigPath'] !== undefined;
    const keepsInheritedFalse =
      options['serviceWorker'] === undefined &&
      (configurationName === undefined
        ? newTargetDefaults?.options
        : newTargetDefaults?.configurations?.[configurationName])?.[
        'serviceWorker'
      ] === false;
    if (options['index'] === '') {
      options['index'] = false;
    }

    // Rename and transform options
    options['browser'] = options['main'];
    if (serverTargetName && typeof options['browser'] === 'string') {
      options['server'] = dirname(options['browser']) + '/main.server.ts';
    }
    if (serviceWorker === true && declaresServiceWorker) {
      // The application builder only accepts a path. The webpack browser
      // builder defaults it in code, and browser-esbuild builds no service
      // worker without one.
      options['serviceWorker'] =
        ngswConfigPath ??
        baseNgswConfigPath ??
        (browserBuilder === 'webpack'
          ? join(project.root, 'ngsw-config.json')
          : false);
    } else if (
      serviceWorker === undefined &&
      baseServiceWorker === true &&
      typeof options['ngswConfigPath'] === 'string'
    ) {
      // A configuration that only changes the config path of the service
      // worker enabled in the base options.
      options['serviceWorker'] = ngswConfigPath;
    } else if (serviceWorker === false && !keepsInheritedFalse) {
      // Without the inherited `false`, the converted base path would take
      // effect, so copy it unless the defaults that apply after the swap give it.
      options['serviceWorker'] = false;
    }

    if (typeof options['polyfills'] === 'string') {
      options['polyfills'] = [options['polyfills']];
    }

    let outputPath = options['outputPath'];
    if (typeof outputPath === 'string') {
      if (!/\/browser\/?$/.test(outputPath)) {
        logger.warn(
          `The output location of the browser build has been updated from "${outputPath}" to ` +
            `"${join(outputPath, 'browser')}". ` +
            'You might need to adjust your deployment pipeline or, as an alternative, ' +
            'set outputPath.browser to "" in order to maintain the previous functionality.'
        );
      } else {
        outputPath = outputPath.replace(/\/browser\/?$/, '');
      }

      options['outputPath'] = {
        base: outputPath,
      };

      if (typeof options['resourcesOutputPath'] === 'string') {
        const media = options['resourcesOutputPath'].replaceAll('/', '');
        if (media && media !== 'media') {
          options['outputPath'] = {
            base: outputPath,
            media: media,
          };
        }
      }
    }

    // Delete removed options
    delete options['vendorChunk'];
    delete options['commonChunk'];
    delete options['resourcesOutputPath'];
    delete options['buildOptimizer'];
    delete options['main'];
    delete options['ngswConfigPath'];
  }

  // Merge browser and server tsconfig
  if (serverTargetName) {
    const browserTsConfigPath = buildTarget?.options?.tsConfig;
    const serverTsConfigPath = project.targets['server']?.options?.tsConfig;

    if (typeof browserTsConfigPath !== 'string') {
      logger.warn(
        `Cannot update project "${projectName}" to use the application executor ` +
          `as the browser tsconfig cannot be located.`
      );
    }

    if (typeof serverTsConfigPath !== 'string') {
      logger.warn(
        `Cannot update project "${projectName}" to use the application executor ` +
          `as the server tsconfig cannot be located.`
      );
    }

    const browserTsConfigJson = readJson(tree, browserTsConfigPath);
    const serverTsConfigJson = readJson(tree, serverTsConfigPath);

    const serverFiles = ['src/main.server.ts', 'src/server.ts'];
    if (tree.exists(join(project.root, 'src/app/app.config.server.ts'))) {
      serverFiles.push('src/app/app.config.server.ts');
    }

    const files = new Set([
      ...(browserTsConfigJson.files ?? []),
      ...(serverTsConfigJson.files ?? []),
    ]);
    // Server files will be added later if needed by the setup-ssr generator
    files.delete('server.ts');
    files.delete('src/server.ts');
    files.delete('src/main.server.ts');

    if (files.size) {
      browserTsConfigJson.files = Array.from(files);
    } else if (browserTsConfigJson.files) {
      delete browserTsConfigJson.files;
    }
    browserTsConfigJson.compilerOptions ?? {};
    browserTsConfigJson.compilerOptions.types = Array.from(
      new Set([
        ...(browserTsConfigJson.compilerOptions.types ?? []),
        ...(serverTsConfigJson.compilerOptions?.types ?? []),
      ])
    );

    if (browserTsConfigJson.exclude?.length) {
      const normalizeExclude = (exclude: string) =>
        exclude.startsWith('./') ? exclude.slice(2) : exclude;
      browserTsConfigJson.exclude = browserTsConfigJson.exclude.filter(
        (exclude: string) => !serverFiles.includes(normalizeExclude(exclude))
      );
    }

    writeJson(tree, browserTsConfigPath, browserTsConfigJson);

    // Delete server tsconfig
    tree.delete(serverTsConfigPath);
  }

  // Update project main tsconfig
  const projectRootTsConfigPath = join(project.root, 'tsconfig.json');
  if (tree.exists(projectRootTsConfigPath)) {
    const rootTsConfigJson = readJson(tree, projectRootTsConfigPath);
    rootTsConfigJson.compilerOptions ?? {};
    rootTsConfigJson.compilerOptions.esModuleInterop = true;
    rootTsConfigJson.compilerOptions.downlevelIteration = undefined;
    rootTsConfigJson.compilerOptions.allowSyntheticDefaultImports = undefined;
    writeJson(tree, projectRootTsConfigPath, rootTsConfigJson);
  }

  // Update server file
  const ssrMainFile = project.targets['server']?.options?.['main'];
  if (typeof ssrMainFile === 'string') {
    tree.delete(ssrMainFile);
    // apply changes so the setup-ssr generator can access the updated project
    updateProjectConfiguration(tree, projectName, project);
    await setupSsr(tree, { project: projectName, skipFormat: true });
    // re-read project configuration as it might have changed
    project = readProjectConfiguration(tree, projectName);
  }

  // Delete all redundant targets
  const { targets } = project;
  if (!targets) {
    throw new Error(`The project "${projectName}" has no targets.`);
  }
  for (const [targetName, target] of Object.entries(targets)) {
    if (redundantExecutors.has(target.executor ?? '')) {
      delete targets[targetName];
    }
  }

  updateProjectConfiguration(tree, projectName, project);
  return true;
}

function getTargetsToConvert(targets: Record<string, TargetConfiguration>): {
  buildTargetName?: string;
  serverTargetName?: string;
} {
  let buildTargetName: string | undefined;
  let serverTargetName: string | undefined;
  for (const target of Object.keys(targets)) {
    if (
      targets[target].executor === '@nx/angular:application' ||
      targets[target].executor === '@angular/build:application' ||
      targets[target].executor === '@angular-devkit/build-angular:application'
    ) {
      logger.warn(
        'The project is already using the application builder. Skipping conversion.'
      );
      return {};
    }

    // build target
    if (executorsToConvert.has(targets[target].executor ?? '')) {
      for (const [, options] of allTargetOptions(targets[target])) {
        if (options.customWebpackConfig) {
          logger.warn(
            `The project is using a custom webpack configuration which is not supported by the esbuild-based application executor. Skipping conversion.`
          );
          return {};
        }
      }

      if (buildTargetName) {
        logger.warn(
          'The project has more than one build target. Skipping conversion.'
        );
        return {};
      }
      buildTargetName = target;
    }

    // server target
    if (serverTargetExecutors.has(targets[target].executor ?? '')) {
      if (targets[target].executor === '@nx/angular:webpack-server') {
        for (const [, options] of allTargetOptions(targets[target])) {
          if (options.customWebpackConfig) {
            logger.warn(
              `The project is using a custom webpack configuration which is not supported by the esbuild-based application executor. Skipping conversion.`
            );
            return {};
          }
        }
      }

      if (serverTargetName) {
        logger.warn(
          'The project has more than one server target. Skipping conversion.'
        );
        return {};
      }
      serverTargetName = target;
    }
  }

  return { buildTargetName, serverTargetName };
}

export default convertToApplicationExecutor;
