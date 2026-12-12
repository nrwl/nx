import { logShowProjectCommand } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  formatFiles,
  GeneratorCallback,
  getDependencyVersionFromPackageJson,
  installPackagesTask,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { initGenerator as jsInitGenerator } from '@nx/js';
import { releaseTasks } from '@nx/js/internal';
import init from '../../generators/init/init';
import { assertSupportedAngularVersion } from '../../utils/assert-supported-angular-version';
import { UnitTestRunner } from '../../utils/test-runners';
import addLintingGenerator from '../add-linting/add-linting';
import {
  acknowledgeAngularBuildScripts,
  acknowledgeLessBuildScripts,
} from '../utils/acknowledge-build-scripts';
import { addJest } from '../utils/add-jest';
import { addVitestAnalog, addVitestAngular } from '../utils/add-vitest';
import { addBuildableLibrariesPostCssDependencies } from '../utils/dependencies';
import { ensureAngularDependencies } from '../utils/ensure-angular-dependencies';
import { assertNotUsingTsSolutionSetup } from '../utils/validations';
import { getAngularBuildVersionRange, versions } from '../utils/version-utils';
import { addModule } from './lib/add-module';
import { addProject } from './lib/add-project';
import { addStandaloneComponent } from './lib/add-standalone-component';
import { createFiles } from './lib/create-files';
import { normalizeOptions } from './lib/normalize-options';
import { NormalizedSchema } from './lib/normalized-schema';
import { setGeneratorDefaults } from './lib/set-generator-defaults';
import { updateLibPackageNpmScope } from './lib/update-lib-package-npm-scope';
import { updateTsConfigFiles } from './lib/update-tsconfig-files';
import { validateOptions } from './lib/validate-options';
import { Schema } from './schema';

export async function libraryGenerator(
  tree: Tree,
  schema: Schema
): Promise<GeneratorCallback> {
  assertSupportedAngularVersion(tree);
  assertNotUsingTsSolutionSetup(tree, 'library');
  validateOptions(schema);

  const options = await normalizeOptions(tree, schema);
  const { libraryOptions } = options;

  const pkgVersions = versions(tree);

  await jsInitGenerator(tree, {
    ...libraryOptions,
    js: false,
    skipFormat: true,
  });
  await init(tree, { ...libraryOptions, skipFormat: true });

  if (!libraryOptions.skipPackageJson) {
    // if zone.js is not installed, we'll never install it as a dependency
    // from the library generator
    ensureAngularDependencies(tree, /*zoneless*/ true);
  }

  const project = await addProject(tree, libraryOptions);

  createFiles(tree, options, project);
  const unitTestRunnerTask = await addUnitTestRunner(tree, libraryOptions);
  updateTsConfigFiles(tree, libraryOptions);
  updateNpmScopeIfBuildableOrPublishable(tree, libraryOptions);
  setGeneratorDefaults(tree, options);

  if (!libraryOptions.standalone) {
    addModule(tree, libraryOptions);
  } else {
    await addStandaloneComponent(tree, options);
  }

  await addLinting(tree, libraryOptions);

  if (
    (libraryOptions.buildable || libraryOptions.publishable) &&
    !libraryOptions.skipPackageJson
  ) {
    acknowledgeAngularBuildScripts(tree);
    if (libraryOptions.useLibraryBuilder) {
      const devDependencies: Record<string, string> = {
        '@angular/build': getAngularBuildVersionRange(tree),
      };
      // ng-packagr depends on less, while @angular/build leaves it optional.
      if (options.componentOptions.style === 'less') {
        devDependencies['less'] = pkgVersions.lessVersion;
        acknowledgeLessBuildScripts(tree);
      }
      addDependenciesToPackageJson(tree, {}, devDependencies, undefined, true);
    } else {
      addDependenciesToPackageJson(
        tree,
        {},
        {
          'ng-packagr': pkgVersions.ngPackagrVersion,
        },
        undefined,
        true
      );
      addBuildableLibrariesPostCssDependencies(tree);
    }
  }

  if (!libraryOptions.skipFormat) {
    await formatFiles(tree);
  }

  const tasks: GeneratorCallback[] = [
    unitTestRunnerTask,
    () => installPackagesTask(tree),
  ];
  if (libraryOptions.publishable) {
    tasks.push(await releaseTasks(tree));
  }
  tasks.push(() => logShowProjectCommand(libraryOptions.name));

  return runTasksInSerial(...tasks);
}

async function addUnitTestRunner(
  host: Tree,
  options: NormalizedSchema['libraryOptions']
): Promise<GeneratorCallback> {
  const zoneless =
    getDependencyVersionFromPackageJson(host, 'zone.js') === null;

  switch (options.unitTestRunner) {
    case UnitTestRunner.Jest:
      await addJest(host, {
        name: options.name,
        projectRoot: options.projectRoot,
        skipPackageJson: options.skipPackageJson,
        strict: options.strict,
        runtimeTsconfigFileName: 'tsconfig.lib.json',
        zoneless,
      });
      return () => {};
    case UnitTestRunner.VitestAngular:
      return addVitestAngular(host, {
        name: options.name,
        projectRoot: options.projectRoot,
        skipPackageJson: options.skipPackageJson,
        useNxUnitTestRunnerExecutor: true,
      });
    case UnitTestRunner.VitestAnalog:
      return addVitestAnalog(host, {
        name: options.name,
        projectRoot: options.projectRoot,
        skipFormat: options.skipFormat,
        skipPackageJson: options.skipPackageJson,
        strict: options.strict,
        zoneless,
      });
    default:
      return () => {};
  }
}

function updateNpmScopeIfBuildableOrPublishable(
  host: Tree,
  options: NormalizedSchema['libraryOptions']
) {
  if (options.buildable || options.publishable) {
    updateLibPackageNpmScope(host, options);
  }
}

async function addLinting(
  host: Tree,
  options: NormalizedSchema['libraryOptions']
) {
  if (options.linter === 'none') {
    return;
  }
  await addLintingGenerator(host, {
    linter: options.linter,
    projectName: options.name,
    projectRoot: options.projectRoot,
    prefix: options.prefix,
    unitTestRunner: options.unitTestRunner,
    enableTypedLinting: options.enableTypedLinting,
    skipFormat: true,
    skipPackageJson: options.skipPackageJson,
  });
}

export default libraryGenerator;
