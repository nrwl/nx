import { determineProjectNameAndRootOptions } from '@nx/devkit/internals/generators';
import { type PackageJson } from '@nx/devkit/internals/utils';
import {
  addProjectConfiguration,
  ensurePackage,
  formatFiles,
  generateFiles,
  readJson,
  readProjectConfiguration,
  runTasksInSerial,
  Tree,
  updateJson,
  updateProjectConfiguration,
  writeJson,
  type GeneratorCallback,
} from '@nx/devkit/generators';
import {
  detectPackageManager,
  getPackageManagerCommand,
  type ProjectConfiguration,
} from '@nx/devkit/workspace';
import { joinPathFragments, names, offsetFromRoot } from '@nx/devkit/utils';
import type { LinterType } from '@nx/js';
import {
  addPropertyToJestConfig,
  configurationGenerator,
  findJestConfig,
} from '@nx/jest';
import { getRelativePathToRootTsConfig, setupVerdaccio } from '@nx/js';
import {
  addLintingToProject,
  addLocalRegistryScripts,
  normalizeLinterOption,
  addProjectToTsSolutionWorkspace,
  isUsingTsSolutionSetup,
} from '@nx/js/internal';
import type { VitestGeneratorSchema } from '@nx/vitest/generators';
import { join } from 'path';
import type { Schema } from './schema';
import { nxVersion } from '../../utils/versions';

interface NormalizedSchema extends Schema {
  projectRoot: string;
  projectName: string;
  pluginPropertyName: string;
  linter: LinterType;
  useProjectJson: boolean;
  isTsSolutionSetup: boolean;
}

async function normalizeOptions(
  host: Tree,
  options: Schema
): Promise<NormalizedSchema> {
  const linter = await normalizeLinterOption(host, options.linter);

  const projectName = options.rootProject ? 'e2e' : `${options.pluginName}-e2e`;

  let projectRoot: string;
  const projectNameAndRootOptions = await determineProjectNameAndRootOptions(
    host,
    {
      name: projectName,
      projectType: 'application',
      directory:
        options.rootProject || !options.projectDirectory
          ? projectName
          : `${options.projectDirectory}-e2e`,
    }
  );
  projectRoot = projectNameAndRootOptions.projectRoot;

  const pluginPropertyName = names(options.pluginName).propertyName;
  const isTsSolutionSetup = isUsingTsSolutionSetup(host);

  return {
    ...options,
    projectName,
    linter,
    pluginPropertyName,
    projectRoot,
    useProjectJson: options.useProjectJson ?? !isTsSolutionSetup,
    isTsSolutionSetup,
  };
}

function validatePlugin(host: Tree, pluginName: string) {
  try {
    readProjectConfiguration(host, pluginName);
  } catch {
    throw new Error(`Project name "${pluginName}" doesn't not exist.`);
  }
}

function addFiles(host: Tree, options: NormalizedSchema) {
  const projectConfiguration = readProjectConfiguration(
    host,
    options.pluginName
  );
  const { name: pluginPackageName } = readJson(
    host,
    join(projectConfiguration.root, 'package.json')
  );

  const simplePluginName = options.pluginName.split('/').pop();

  // One manager drives workspace creation, the install and the checks, so the
  // generated e2e test cannot straddle two.
  const packageManager = options.packageManager ?? detectPackageManager();
  const packageManagerCommands = getPackageManagerCommand(packageManager);
  // npx otherwise runs from the enclosing workspace package instead of the requested cwd.
  if (packageManagerCommands.dlx === 'npx') {
    packageManagerCommands.dlx += ' --workspaces=false';
  }

  generateFiles(host, join(__dirname, './files'), options.projectRoot, {
    ...options,
    tmpl: '',
    rootTsConfigPath: getRelativePathToRootTsConfig(host, options.projectRoot),
    packageManagerCommands,
    packageManager,
    pluginPackageName,
    simplePluginName,
  });
}

async function addJest(host: Tree, options: NormalizedSchema) {
  const projectConfiguration: ProjectConfiguration = {
    name: options.projectName,
    root: options.projectRoot,
    projectType: 'application',
    sourceRoot: `${options.projectRoot}/src`,
    implicitDependencies: [options.pluginName],
  };

  if (options.isTsSolutionSetup) {
    writeJson<PackageJson>(
      host,
      joinPathFragments(options.projectRoot, 'package.json'),
      {
        name: options.projectName,
        version: '0.0.1',
        private: true,
      }
    );
    updateProjectConfiguration(host, options.projectName, projectConfiguration);
  } else {
    projectConfiguration.targets = {};
    addProjectConfiguration(host, options.projectName, projectConfiguration);
  }

  const jestTask = await configurationGenerator(host, {
    project: options.projectName,
    targetName: 'e2e',
    setupFile: 'none',
    supportTsx: false,
    skipSerializers: true,
    skipFormat: true,
    compiler: options.isTsSolutionSetup ? 'swc' : undefined,
  });

  const { startLocalRegistryPath, stopLocalRegistryPath } =
    addLocalRegistryScripts(host);

  const jestConfigPath = findJestConfig(host, options.projectRoot);
  if (!jestConfigPath) {
    throw new Error(
      `Could not find Jest config for project ${options.projectName} at ${options.projectRoot}`
    );
  }

  addPropertyToJestConfig(
    host,
    jestConfigPath,
    'globalSetup',
    join(offsetFromRoot(options.projectRoot), startLocalRegistryPath)
  );
  addPropertyToJestConfig(
    host,
    jestConfigPath,
    'globalTeardown',
    join(offsetFromRoot(options.projectRoot), stopLocalRegistryPath)
  );

  const project = readProjectConfiguration(host, options.projectName);
  project.targets ??= {};
  // The e2e target is inferred, so this partial target merges onto it.
  const e2eTarget = project.targets.e2e;
  project.targets.e2e = {
    ...e2eTarget,
    dependsOn: [`^build`],
    options: {
      ...e2eTarget?.options,
      runInBand: true,
    },
  };

  updateProjectConfiguration(host, options.projectName, project);

  return jestTask;
}

async function addVitest(host: Tree, options: NormalizedSchema) {
  const projectConfiguration: ProjectConfiguration = {
    name: options.projectName,
    root: options.projectRoot,
    projectType: 'application',
    sourceRoot: `${options.projectRoot}/src`,
    implicitDependencies: [options.pluginName],
  };

  if (options.isTsSolutionSetup) {
    writeJson<PackageJson>(
      host,
      joinPathFragments(options.projectRoot, 'package.json'),
      {
        name: options.projectName,
        version: '0.0.1',
        private: true,
      }
    );
    updateProjectConfiguration(host, options.projectName, projectConfiguration);
  } else {
    projectConfiguration.targets = {};
    addProjectConfiguration(host, options.projectName, projectConfiguration);
  }

  ensurePackage('@nx/vitest', nxVersion);
  // Use `require` rather than a dynamic `import()`: `ensurePackage` makes the
  // on-demand-installed package resolvable via CJS resolution only, so a true
  // ESM dynamic import cannot see the temp install.
  const {
    configurationGenerator: vitestConfigurationGenerator,
  }: typeof import('@nx/vitest/generators') = require('@nx/vitest/generators');

  const vitestTask = await vitestConfigurationGenerator(host, {
    project: options.projectName,
    testTarget: 'e2e',
    skipFormat: true,
    testEnvironment: 'node',
    coverageProvider: 'none',
  } satisfies Partial<VitestGeneratorSchema>);

  addLocalRegistryScripts(host);

  // Vitest has no `globalTeardown` option. Its `globalSetup` file must export
  // both `setup` and `teardown`, so wire the local registry scripts through a
  // wrapper module. Without the teardown, the verdaccio process started in
  // setup outlives the test run.
  const vitestGlobalSetupPath = 'tools/scripts/vitest-global-setup.ts';
  if (!host.exists(vitestGlobalSetupPath)) {
    host.write(
      vitestGlobalSetupPath,
      `/**
 * This script adapts the local registry scripts to vitest's globalSetup
 * lifecycle: vitest calls the exported setup and teardown functions around
 * the test run.
 */

export { default as setup } from './start-local-registry';
export { default as teardown } from './stop-local-registry';
`
    );
  }

  // Add globalSetup to vitest config
  // Check for both .mts and .ts extensions (mts is checked first as it's the default created by @nx/vitest)
  const vitestConfigExtensions = ['mts', 'ts'];
  let vitestConfigPath: string | undefined;

  for (const ext of vitestConfigExtensions) {
    const configPath = joinPathFragments(
      options.projectRoot,
      `vitest.config.${ext}`
    );
    if (host.exists(configPath)) {
      vitestConfigPath = configPath;
      break;
    }
  }

  let vitestConfig = vitestConfigPath
    ? host.read(vitestConfigPath, 'utf-8')
    : null;
  if (vitestConfigPath && vitestConfig !== null) {
    const globalSetupPath = join(
      offsetFromRoot(options.projectRoot),
      vitestGlobalSetupPath
    );

    // Insert globalSetup in the test config
    // Look for 'test: {' and insert our properties right after the opening brace
    const testConfigRegex = /(test:\s*\{\s*)/;
    const match = testConfigRegex.exec(vitestConfig);

    if (match) {
      // Extract the indentation from the next line to maintain consistent formatting
      const afterMatch = vitestConfig.slice(match.index + match[0].length);
      const nextLineMatch = afterMatch.match(/\n(\s*)/);
      const indent = nextLineMatch ? nextLineMatch[1] : '    ';

      vitestConfig = vitestConfig.replace(
        testConfigRegex,
        `$1\n${indent}globalSetup: '${globalSetupPath}',`
      );
      host.write(vitestConfigPath, vitestConfig);
    } else {
      // If we can't find the test config block, log a warning
      throw new Error(
        `Could not find test configuration block in ${vitestConfigPath}. Please manually add the globalSetup property.`
      );
    }
  } else {
    // This should not happen as the vitest configuration generator should create the config file
    throw new Error(
      `Could not find Vitest config for project ${options.projectName} at ${options.projectRoot}`
    );
  }

  const project = readProjectConfiguration(host, options.projectName);
  project.targets ??= {};
  const e2eTarget = project.targets.e2e;

  // The suites share a single tmp/test-project directory, so they have to run
  // one at a time. Vitest 4 removed `poolOptions`, and nested options do not
  // survive the argv round-trip anyway, so use the scalar options. The e2e
  // target is inferred, so this partial target merges onto it.
  project.targets.e2e = {
    ...e2eTarget,
    dependsOn: [`^build`],
    options: {
      ...e2eTarget?.options,
      maxWorkers: 1,
      isolate: false,
    },
  };

  updateProjectConfiguration(host, options.projectName, project);

  return vitestTask;
}

async function addLintingToApplication(
  tree: Tree,
  options: NormalizedSchema
): Promise<GeneratorCallback> {
  return addLintingToProject(tree, {
    linter: options.linter,
    project: options.projectName,
    tsConfigPaths: [
      joinPathFragments(options.projectRoot, 'tsconfig.app.json'),
    ],
    unitTestRunner: options.testRunner ?? 'jest',
    enableTypedLinting: false,
  });
}

function updatePluginPackageJson(tree: Tree, options: NormalizedSchema) {
  const { root } = readProjectConfiguration(tree, options.pluginName);
  updateJson(tree, joinPathFragments(root, 'package.json'), (json) => {
    // to publish the plugin, we need to remove the private flag
    delete json.private;
    return json;
  });
}

export async function e2eProjectGenerator(host: Tree, schema: Schema) {
  return await e2eProjectGeneratorInternal(host, {
    useProjectJson: true,
    ...schema,
  });
}

export async function e2eProjectGeneratorInternal(host: Tree, schema: Schema) {
  const tasks: GeneratorCallback[] = [];

  validatePlugin(host, schema.pluginName);
  const options = await normalizeOptions(host, schema);

  // Default to jest if no testRunner is specified
  options.testRunner = options.testRunner ?? 'jest';

  addFiles(host, options);
  tasks.push(
    await setupVerdaccio(host, {
      skipFormat: true,
    })
  );

  // Add test runner based on the testRunner option
  if (options.testRunner === 'vitest') {
    tasks.push(await addVitest(host, options));
  } else {
    tasks.push(await addJest(host, options));
  }

  updatePluginPackageJson(host, options);

  if (options.linter !== 'none') {
    tasks.push(
      await addLintingToApplication(host, {
        ...options,
      })
    );
  }

  if (options.isTsSolutionSetup && !options.rootProject) {
    // update root  tsconfig.json references with the new lib tsconfig
    updateJson(host, 'tsconfig.json', (json) => {
      json.references ??= [];
      json.references.push({
        path: options.projectRoot.startsWith('./')
          ? options.projectRoot
          : './' + options.projectRoot,
      });
      return json;
    });
  }

  // If we are using the new TS solution
  // We need to update the workspace file (package.json or pnpm-workspaces.yaml) to include the new project
  if (options.isTsSolutionSetup) {
    await addProjectToTsSolutionWorkspace(host, options.projectRoot);
  }

  if (!options.skipFormat) {
    await formatFiles(host);
  }

  return runTasksInSerial(...tasks);
}

export default e2eProjectGenerator;
