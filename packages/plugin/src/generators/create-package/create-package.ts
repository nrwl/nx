import {
  addDependenciesToPackageJson,
  formatFiles,
  generateFiles,
  GeneratorCallback,
  readJson,
  readProjectConfiguration,
  runTasksInSerial,
  Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/workspace';
import { joinPathFragments } from '@nx/devkit/utils';
import {
  libraryGenerator as jsLibraryGenerator,
  addTsLibDependencies,
} from '@nx/js';
import {
  getProjectSourceRoot,
  isUsingTsSolutionSetup,
  tsLibVersion,
} from '@nx/js/internal';
import { addPropertyToJestConfig, findJestConfig } from '@nx/jest';
import { join } from 'path';
import { hasGenerator } from '../../utils/has-generator';
import { generatorGenerator } from '../generator/generator';
import { CreatePackageSchema } from './schema';
import { NormalizedSchema, normalizeSchema } from './utils/normalize-schema';
import { type PackageJson, nxVersion } from '@nx/devkit/internals/utils';

export async function createPackageGenerator(
  host: Tree,
  schema: CreatePackageSchema
) {
  return await createPackageGeneratorInternal(host, {
    useProjectJson: true,
    ...schema,
  });
}

export async function createPackageGeneratorInternal(
  host: Tree,
  schema: CreatePackageSchema
) {
  const tasks: GeneratorCallback[] = [];

  const options = await normalizeSchema(host, schema);
  const pluginPackageName = await addPresetGenerator(host, options);

  if (options.bundler === 'tsc') {
    tasks.push(addTsLibDependencies(host));
  }

  const installTask = addDependenciesToPackageJson(
    host,
    {
      'create-nx-workspace': nxVersion,
    },
    {}
  );
  tasks.push(installTask);

  const cliPackageTask = await createCliPackage(
    host,
    options,
    pluginPackageName
  );
  tasks.push(cliPackageTask);

  if (options.e2eProject) {
    addE2eProject(host, options, options.e2eProject);
  }

  if (!options.skipFormat) {
    await formatFiles(host);
  }

  return runTasksInSerial(...tasks);
}

/**
 * Add a preset generator to the plugin if it doesn't exist
 * @param host
 * @param schema
 * @returns package name of the plugin
 */
async function addPresetGenerator(
  host: Tree,
  schema: NormalizedSchema
): Promise<string> {
  const { root: projectRoot } = readProjectConfiguration(host, schema.project);
  if (!hasGenerator(host, schema.project, 'preset')) {
    await generatorGenerator(host, {
      name: 'preset',
      path: join(projectRoot, 'src/generators/preset/generator'),
      unitTestRunner: schema.unitTestRunner,
      skipFormat: true,
      // Lint checks are an ESLint-only feature; asking for them under any other
      // linter makes `pluginLintCheckGenerator` log an error and do nothing.
      skipLintChecks: schema.linter !== 'eslint',
    });
  }

  return readJson(host, joinPathFragments(projectRoot, 'package.json'))?.name;
}

async function createCliPackage(
  host: Tree,
  options: NormalizedSchema,
  pluginPackageName: string
) {
  const jsLibraryTask = await jsLibraryGenerator(host, {
    ...options,
    directory: options.directory,
    rootProject: false,
    config: 'project',
    publishable: true,
    bundler: options.bundler,
    importPath: options.name,
    skipFormat: true,
    skipTsConfig: true,
    useTscExecutor: true,
  });

  host.delete(joinPathFragments(options.projectRoot, 'src'));

  if (options.unitTestRunner === 'jest') {
    // src and its spec are removed above, so the package has no tests yet.
    const jestConfig = findJestConfig(host, options.projectRoot);
    if (jestConfig) {
      addPropertyToJestConfig(host, jestConfig, 'passWithNoTests', true);
    }
  }

  const isTsSolutionSetup = isUsingTsSolutionSetup(host);

  // Add the bin entry to the package.json
  updateJson<PackageJson>(
    host,
    joinPathFragments(options.projectRoot, 'package.json'),
    (packageJson) => {
      packageJson.bin = {
        [options.name]: './bin/index.js',
      };
      if (isTsSolutionSetup) {
        packageJson.bin[options.name] = './dist/bin/index.js';
        // this package only exposes a binary entry point and no JS programmatic API
        delete packageJson.main;
        delete packageJson.types;
        delete packageJson.typings;
        delete packageJson.exports;
      }
      packageJson.dependencies = {
        'create-nx-workspace': nxVersion,
        ...(options.bundler === 'tsc' && { tslib: tsLibVersion }),
      };
      return packageJson;
    }
  );

  // update project build target to use the bin entry
  const projectConfiguration = readProjectConfiguration(
    host,
    options.projectName
  );
  projectConfiguration.sourceRoot = joinPathFragments(
    options.projectRoot,
    'bin'
  );
  const buildTarget = projectConfiguration.targets?.build;
  if (!buildTarget) {
    throw new Error(
      `Could not find a build target for project ${options.projectName}.`
    );
  }
  buildTarget.options.main = joinPathFragments(
    options.projectRoot,
    'bin/index.ts'
  );
  projectConfiguration.implicitDependencies = [options.project];
  if (options.isTsSolutionSetup) {
    if (options.bundler === 'tsc') {
      buildTarget.options.generatePackageJson = false;
    } else if (options.bundler === 'swc') {
      delete buildTarget.options.stripLeadingPaths;
    }
  }
  updateProjectConfiguration(host, options.projectName, projectConfiguration);

  // Add bin files and update rootDir in tsconfg.lib.json
  updateJson(
    host,
    joinPathFragments(options.projectRoot, 'tsconfig.lib.json'),
    (tsConfig) => {
      tsConfig.include.push('bin/**/*.ts');
      tsConfig.compilerOptions ??= {};
      tsConfig.compilerOptions.rootDir = '.';
      return tsConfig;
    }
  );

  generateFiles(
    host,
    joinPathFragments(__dirname, './files/create-framework-package'),
    options.projectRoot,
    {
      ...options,
      preset: pluginPackageName,
      tmpl: '',
    }
  );

  return jsLibraryTask;
}

/**
 * Add a test file to plugin e2e project
 * @param host
 * @param options
 * @returns
 */
function addE2eProject(
  host: Tree,
  options: NormalizedSchema,
  e2eProject: string
) {
  const e2eProjectConfiguration = readProjectConfiguration(host, e2eProject);
  const projectConfiguration = readProjectConfiguration(host, options.project);
  const { name: pluginPackageName } = readJson(
    host,
    join(projectConfiguration.root, 'package.json')
  );

  const packageManager = detectPackageManager();

  generateFiles(
    host,
    joinPathFragments(__dirname, './files/e2e'),
    getProjectSourceRoot(e2eProjectConfiguration, host),
    {
      pluginName: options.project,
      cliName: options.name,
      packageManager,
      packageManagerCommands: getPackageManagerCommand(packageManager),
      pluginPackageName,
      tmpl: '',
    }
  );
}

export default createPackageGenerator;
