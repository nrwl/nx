import {
  addBuildTargetDefaults,
  readTargetDefaultsForTarget,
} from '@nx/devkit/internals/generators';
import { mergeTargetConfigurations } from '@nx/devkit/internals/graph-plugins';
import { PackageJson } from '@nx/devkit/internals/utils';
import {
  formatFiles,
  readJson,
  readNxJson,
  readProjectConfiguration,
  Tree,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { getOutputDir, getUpdatedPackageJsonContent } from '@nx/js';
import {
  getImportPath,
  getDefinedCustomConditionName,
  getProjectSourceRoot,
  isUsingTsSolutionSetup,
  TS_SOLUTION_SETUP_TSCONFIG_INPUT,
} from '@nx/js/internal';
import { basename, dirname, join } from 'node:path/posix';
import { getOutExtension } from '../../executors/esbuild/lib/build-esbuild-options';
import { EsBuildExecutorOptions } from '../../executors/esbuild/schema';
import { assertSupportedEsbuildVersion } from '../../utils/assert-supported-esbuild-version';
import { esbuildInitGenerator } from '../init/init';
import { EsBuildProjectSchema } from './schema';

type NormalizedEsBuildProjectSchema = EsBuildProjectSchema & {
  buildTarget: string;
};

export async function configurationGenerator(
  tree: Tree,
  options: EsBuildProjectSchema
) {
  assertSupportedEsbuildVersion(tree);

  const task = await esbuildInitGenerator(tree, {
    ...options,
    skipFormat: true,
  });
  const buildTarget = (options.buildTarget ??= 'build');
  const normalizedOptions = { ...options, buildTarget };
  const isTsSolutionSetup = isUsingTsSolutionSetup(tree);
  checkForTargetConflicts(tree, normalizedOptions);
  addBuildTarget(tree, normalizedOptions, isTsSolutionSetup);
  updatePackageJson(tree, normalizedOptions, isTsSolutionSetup);
  await formatFiles(tree);
  return task;
}

function checkForTargetConflicts(
  tree: Tree,
  options: NormalizedEsBuildProjectSchema
) {
  if (options.skipValidation) return;
  const project = readProjectConfiguration(tree, options.project);
  if (project.targets?.[options.buildTarget]) {
    throw new Error(
      `Project "${options.project}" already has a ${options.buildTarget} target. Pass --skipValidation to ignore this error.`
    );
  }
}

function addBuildTarget(
  tree: Tree,
  options: NormalizedEsBuildProjectSchema,
  isTsSolutionSetup: boolean
) {
  addBuildTargetDefaults(tree, '@nx/esbuild:esbuild', options.buildTarget, [
    TS_SOLUTION_SETUP_TSCONFIG_INPUT,
    // A dependency consumed as built is read from its build's outputs.
    { dependentTasksOutputFiles: '**/*', transitive: true },
  ]);
  const project = readProjectConfiguration(tree, options.project);

  const prevBuildOptions = project.targets?.[options.buildTarget]?.options;
  const tsConfig = prevBuildOptions?.tsConfig ?? getTsConfigFile(tree, options);

  let outputPath = prevBuildOptions?.outputPath;
  if (!outputPath) {
    outputPath = isTsSolutionSetup
      ? joinPathFragments(project.root, 'dist')
      : joinPathFragments(
          'dist',
          project.root === '.' ? options.project : project.root
        );
  }

  const buildOptions: EsBuildExecutorOptions = {
    main: prevBuildOptions?.main ?? getMainFile(tree, options),
    outputPath,
    outputFileName: 'main.js',
    tsConfig,
    platform: options.platform,
    format: options.format,
  };

  if (isTsSolutionSetup) {
    buildOptions.declarationRootDir = getProjectSourceRoot(project, tree);
  } else {
    buildOptions.assets = [];

    if (tree.exists(joinPathFragments(project.root, 'README.md'))) {
      buildOptions.assets.push({
        glob: `${project.root}/README.md`,
        input: '.',
        output: '.',
      });
    }
  }

  if (options.platform === 'browser') {
    buildOptions.outputHashing = 'all';
    buildOptions.minify = true;
  }

  updateProjectConfiguration(tree, options.project, {
    ...project,
    targets: {
      ...project.targets,
      [options.buildTarget]: {
        executor: '@nx/esbuild:esbuild',
        outputs: ['{options.outputPath}'],
        defaultConfiguration: 'production',
        options: buildOptions,
        configurations: {
          development: {
            minify: false,
          },
          production: {
            minify: true,
          },
        },
      },
    },
  });
}

function updatePackageJson(
  tree: Tree,
  options: NormalizedEsBuildProjectSchema,
  isTsSolutionSetup: boolean
) {
  const project = readProjectConfiguration(tree, options.project);

  const packageJsonPath = join(project.root, 'package.json');
  let packageJson: PackageJson;
  if (tree.exists(packageJsonPath)) {
    if (!isTsSolutionSetup) {
      return;
    }

    packageJson = readJson(tree, packageJsonPath);
  } else {
    packageJson = {
      name: getImportPath(tree, options.project),
      version: '0.0.1',
    };
  }

  if (isTsSolutionSetup) {
    const nxJson = readNxJson(tree);
    const projectTarget = project.targets?.[options.buildTarget];
    if (!projectTarget) {
      throw new Error(
        `Project "${options.project}" does not have a ${options.buildTarget} target.`
      );
    }
    const mergedTarget = mergeTargetConfigurations(
      projectTarget,
      readTargetDefaultsForTarget(
        options.buildTarget,
        nxJson?.targetDefaults,
        projectTarget.executor
      ) ?? undefined
    );

    const {
      declarationRootDir = '.',
      main,
      outputPath,
      outputFileName,
      // the executor option defaults to [esm]
      format = ['esm'],
      esbuildOptions,
    } = mergedTarget.options;

    // can't use the declarationRootDir as rootDir because it only affects the typings,
    // not the runtime entry point
    packageJson = getUpdatedPackageJsonContent(packageJson, {
      main,
      outputPath,
      projectRoot: project.root,
      generateExportsField: true,
      packageJsonPath,
      format,
      outputFileName,
      outputFileExtensionForCjs: getOutExtension('cjs', {
        // there's very little chance that the user would have defined a custom esbuild config
        // since that's an Nx specific file that we're not generating here and we're setting up
        // the build for esbuild now
        userDefinedBuildOptions: esbuildOptions,
      }),
      outputFileExtensionForEsm: getOutExtension('esm', {
        userDefinedBuildOptions: esbuildOptions,
      }),
      developmentConditionName: getDefinedCustomConditionName(tree),
    });

    if (declarationRootDir !== dirname(main)) {
      // the declaration file entry point will be output to a location
      // different than the runtime entry point, adjust accodingly
      const outputDir = getOutputDir({
        main,
        outputPath,
        projectRoot: project.root,
        packageJsonPath,
        rootDir: declarationRootDir,
      });
      if (!options.main) {
        throw new Error('The "main" option is required.');
      }
      const mainFile = basename(options.main).replace(/\.[tj]s$/, '');
      const typingsFile = `${outputDir}${mainFile}.d.ts`;
      packageJson.types = typingsFile;
      const rootExport =
        typeof packageJson.exports === 'object'
          ? packageJson.exports['.']
          : undefined;
      if (typeof rootExport !== 'object') {
        throw new Error(`Expected an object "." export in ${packageJsonPath}.`);
      }
      rootExport.types = typingsFile;
    }
  }

  writeJson(tree, packageJsonPath, packageJson);
}

function getMainFile(tree: Tree, options: EsBuildProjectSchema) {
  const project = readProjectConfiguration(tree, options.project);
  const candidates = [
    joinPathFragments(project.root, 'src/main.ts'),
    joinPathFragments(project.root, 'src/index.ts'),
  ];
  for (const file of candidates) {
    if (tree.exists(file)) return file;
  }
  return options.main;
}

function getTsConfigFile(tree: Tree, options: EsBuildProjectSchema) {
  const project = readProjectConfiguration(tree, options.project);
  const candidates = [
    joinPathFragments(project.root, 'tsconfig.lib.json'),
    joinPathFragments(project.root, 'tsconfig.app.json'),
  ];
  for (const file of candidates) {
    if (tree.exists(file)) return file;
  }
  return options.tsConfig;
}

export default configurationGenerator;
