import {
  addBuildTargetDefaults,
  readTargetDefaultsForTarget,
} from '@nx/devkit/internals/generators';
import { mergeTargetConfigurations } from '@nx/devkit/internals/graph-plugins';
import { tsEnums } from '@nx/devkit/internals/js';
import { type PackageJson } from '@nx/devkit/internals/utils';
import {
  ensurePackage,
  formatFiles,
  readJson,
  readNxJson,
  readProjectConfiguration,
  runTasksInSerial,
  updateNxJson,
  updateProjectConfiguration,
  writeJson,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { type ProjectConfiguration } from '@nx/devkit/workspace';
import { basename, dirname, join } from 'node:path/posix';
import { assertSupportedTypescriptVersion } from '../../utils/assert-supported-typescript-version';
import { getImportPath } from '../../utils/get-import-path';
import {
  getUpdatedPackageJsonContent,
  type SupportedFormat,
} from '../../utils/package-json/update-package-json';
import { addSwcConfig } from '../../utils/swc/add-swc-config';
import { addSwcDependencies } from '../../utils/swc/add-swc-dependencies';
import { ensureProjectIsIncludedInPluginRegistrations } from '../../utils/typescript/plugin';
import {
  createTreeParseConfigHost,
  readTsConfig,
} from '../../utils/typescript/ts-config';
import {
  getDefinedCustomConditionName,
  getProjectSourceRoot,
  isUsingTsSolutionSetup,
} from '../../utils/typescript/ts-solution-setup';
import { nxVersion } from '../../utils/versions';
import { SetupBuildGeneratorSchema } from './schema';

type NormalizedSetupBuildGeneratorSchema = SetupBuildGeneratorSchema &
  Required<
    Pick<SetupBuildGeneratorSchema, 'buildTarget' | 'main' | 'tsConfig'>
  >;

export async function setupBuildGenerator(
  tree: Tree,
  options: SetupBuildGeneratorSchema
): Promise<GeneratorCallback> {
  assertSupportedTypescriptVersion(tree);

  const tasks: GeneratorCallback[] = [];
  const project = readProjectConfiguration(tree, options.project);
  options.buildTarget ??= 'build';
  const prevBuildOptions = project.targets?.[options.buildTarget]?.options;

  project.targets ??= {};

  let mainFile: string | undefined;
  if (prevBuildOptions?.main) {
    mainFile = prevBuildOptions.main;
  } else if (options.main) {
    mainFile = options.main;
  } else {
    const root = getProjectSourceRoot(project, tree);
    for (const f of [
      joinPathFragments(root, 'main.ts'),
      joinPathFragments(root, 'main.js'),
      joinPathFragments(root, 'index.ts'),
      joinPathFragments(root, 'index.js'),
    ]) {
      if (tree.exists(f)) {
        mainFile = f;
        break;
      }
    }
  }
  if (!mainFile || !tree.exists(mainFile)) {
    throw new Error(
      `Cannot locate a main file for ${options.project}. Please specify one using --main=<file-path>.`
    );
  }
  options.main = mainFile;

  let tsConfigFile: string | undefined;
  if (prevBuildOptions?.tsConfig) {
    tsConfigFile = prevBuildOptions.tsConfig;
  } else if (options.tsConfig) {
    tsConfigFile = options.tsConfig;
  } else {
    for (const f of [
      'tsconfig.lib.json',
      'tsconfig.app.json',
      'tsconfig.json',
    ]) {
      const candidate = joinPathFragments(project.root, f);
      if (tree.exists(candidate)) {
        tsConfigFile = candidate;
        break;
      }
    }
  }
  if (!tsConfigFile || !tree.exists(tsConfigFile)) {
    throw new Error(
      `Cannot locate a tsConfig file for ${options.project}. Please specify one using --tsConfig=<file-path>.`
    );
  }
  options.tsConfig = tsConfigFile;
  const normalizedOptions: NormalizedSetupBuildGeneratorSchema = {
    ...options,
    buildTarget: options.buildTarget,
    main: mainFile,
    tsConfig: tsConfigFile,
  };

  const isTsSolutionSetup = isUsingTsSolutionSetup(tree);
  switch (options.bundler) {
    case 'vite': {
      const { viteConfigurationGenerator } = ensurePackage(
        '@nx/vite',
        nxVersion
      );
      const task = await viteConfigurationGenerator(tree, {
        buildTarget: options.buildTarget,
        project: options.project,
        newProject: false,
        uiFramework: 'none',
        includeVitest: false,
        includeLib: true,
        skipFormat: true,
      });
      tasks.push(task);
      break;
    }
    case 'esbuild': {
      const { configurationGenerator } = ensurePackage(
        '@nx/esbuild',
        nxVersion
      );
      const task = await configurationGenerator(tree, {
        main: mainFile,
        buildTarget: options.buildTarget,
        project: options.project,
        skipFormat: true,
        skipValidation: true,
        format: isTsSolutionSetup ? ['esm'] : ['cjs'],
      });
      tasks.push(task);
      break;
    }
    case 'rollup': {
      const { configurationGenerator } = ensurePackage('@nx/rollup', nxVersion);
      const task = await configurationGenerator(tree, {
        buildTarget: options.buildTarget,
        main: mainFile,
        tsConfig: tsConfigFile,
        project: options.project,
        compiler: 'tsc',
        format: isTsSolutionSetup ? ['esm'] : ['cjs', 'esm'],
        skipFormat: true,
        skipValidation: true,
      });
      tasks.push(task);
      break;
    }
    case 'tsc': {
      if (isTsSolutionSetup) {
        const nxJson = readNxJson(tree);
        if (!nxJson) {
          throw new Error('Cannot find nx.json');
        }
        ensureProjectIsIncludedInPluginRegistrations(
          nxJson,
          project.root,
          options.buildTarget
        );
        updateNxJson(tree, nxJson);
        updatePackageJsonForTsc(tree, normalizedOptions, project);
      } else {
        addBuildTargetDefaults(tree, '@nx/js:tsc');

        const outputPath = joinPathFragments('dist', project.root);
        project.targets[options.buildTarget] = {
          executor: `@nx/js:tsc`,
          outputs: ['{options.outputPath}'],
          options: {
            outputPath,
            main: mainFile,
            tsConfig: tsConfigFile,
            assets: [],
          },
        };
        updateProjectConfiguration(tree, options.project, project);
      }
      break;
    }
    case 'swc': {
      addBuildTargetDefaults(tree, '@nx/js:swc');

      const outputPath = isTsSolutionSetup
        ? joinPathFragments(project.root, 'dist')
        : joinPathFragments('dist', project.root);
      project.targets[options.buildTarget] = {
        executor: `@nx/js:swc`,
        outputs: ['{options.outputPath}'],
        options: {
          outputPath,
          main: mainFile,
          tsConfig: tsConfigFile,
        },
      };

      if (isTsSolutionSetup) {
        project.targets[options.buildTarget].options.stripLeadingPaths = true;
      } else {
        project.targets[options.buildTarget].options.assets = [];
      }

      updateProjectConfiguration(tree, options.project, project);
      tasks.push(addSwcDependencies(tree));
      addSwcConfig(tree, project.root, isTsSolutionSetup ? 'es6' : 'commonjs');
      if (isTsSolutionSetup) {
        updatePackageJsonForSwc(tree, normalizedOptions, project);
      }
    }
  }

  await formatFiles(tree);

  return runTasksInSerial(...tasks);
}

export default setupBuildGenerator;

function updatePackageJsonForTsc(
  tree: Tree,
  options: NormalizedSetupBuildGeneratorSchema,
  project: ProjectConfiguration
) {
  const tsconfig = readTsConfig(
    options.tsConfig,
    createTreeParseConfigHost(tree)
  );

  let main: string;
  let rootDir: string;
  let outputPath: string;
  if (project.targets?.[options.buildTarget]) {
    const mergedTarget = mergeTargetDefaults(
      tree,
      project,
      options.buildTarget
    );
    ({ main, rootDir, outputPath } = mergedTarget.options);
  } else {
    main = options.main;

    ({ rootDir = project.root } = tsconfig.options);
    const tsOutFile = tsconfig.options.outFile;

    if (tsOutFile) {
      main = join(project.root, basename(tsOutFile));
      outputPath = dirname(tsOutFile);
    } else {
      outputPath = tsconfig.options.outDir || project.root;
    }
  }

  const module = Object.entries(tsEnums.ModuleKind).find(
    ([, kind]) => kind === tsconfig.options.module
  )?.[0];
  if (!module) {
    throw new Error(
      `Cannot determine the module kind from ${options.tsConfig}.`
    );
  }
  const format: SupportedFormat[] = module.toLowerCase().startsWith('es')
    ? ['esm']
    : ['cjs'];

  updatePackageJson(
    tree,
    options.project,
    project.root,
    main,
    outputPath,
    rootDir,
    format
  );
}

function updatePackageJsonForSwc(
  tree: Tree,
  options: NormalizedSetupBuildGeneratorSchema,
  project: ProjectConfiguration
) {
  const mergedTarget = mergeTargetDefaults(tree, project, options.buildTarget);
  const {
    main,
    outputPath,
    swcrc: swcrcPath = join(project.root, '.swcrc'),
  } = mergedTarget.options;

  const swcrc = readJson(tree, swcrcPath);
  const format: SupportedFormat[] = swcrc.module?.type?.startsWith('es')
    ? ['esm']
    : ['cjs'];

  updatePackageJson(
    tree,
    options.project,
    project.root,
    main,
    outputPath,
    // we set the `stripLeadingPaths` option, so the rootDir would match the dirname of the entry point
    dirname(main),
    format
  );
}

function updatePackageJson(
  tree: Tree,
  projectName: string,
  projectRoot: string,
  main: string,
  outputPath: string,
  rootDir: string,
  format?: SupportedFormat[]
) {
  const packageJsonPath = join(projectRoot, 'package.json');
  let packageJson: PackageJson;
  if (tree.exists(packageJsonPath)) {
    packageJson = readJson(tree, packageJsonPath);
  } else {
    packageJson = {
      name: getImportPath(tree, projectName),
      version: '0.0.1',
    };
  }

  packageJson = getUpdatedPackageJsonContent(packageJson, {
    main,
    outputPath,
    projectRoot,
    generateExportsField: true,
    packageJsonPath,
    rootDir,
    format,
    developmentConditionName: getDefinedCustomConditionName(tree),
  });
  writeJson(tree, packageJsonPath, packageJson);
}

function mergeTargetDefaults(
  tree: Tree,
  project: ProjectConfiguration,
  buildTarget: string
) {
  const nxJson = readNxJson(tree);
  const projectTarget = project.targets?.[buildTarget];
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  if (!projectTarget) {
    throw new Error(
      `Cannot find target "${buildTarget}" in project "${project.name}".`
    );
  }

  return mergeTargetConfigurations(
    projectTarget,
    readTargetDefaultsForTarget(
      buildTarget,
      nxJson.targetDefaults,
      projectTarget.executor
    ) ?? undefined
  );
}
