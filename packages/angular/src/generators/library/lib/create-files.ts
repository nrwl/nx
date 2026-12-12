import type { Tree } from '@nx/devkit/generators';
import { generateFiles, updateJson } from '@nx/devkit/generators';
import { joinPathFragments, names, offsetFromRoot } from '@nx/devkit/utils';
import { getRootTsConfigFileName } from '@nx/js';
import { getProjectSourceRoot } from '@nx/js/internal';
import { parse } from 'semver';
import { UnitTestRunner } from '../../../utils/test-runners';
import type { AngularProjectConfiguration } from '../../../utils/types';
import { getInstalledAngularVersion } from '../../utils/version-utils';
import type { NormalizedSchema } from './normalized-schema';

export function createFiles(
  tree: Tree,
  options: NormalizedSchema,
  project: AngularProjectConfiguration
) {
  const rootOffset = offsetFromRoot(options.libraryOptions.projectRoot);
  const libNames = names(options.libraryOptions.fileName);
  const pathToComponent = options.componentOptions.flat
    ? options.libraryOptions.fileName
    : joinPathFragments(
        options.libraryOptions.fileName,
        options.libraryOptions.fileName
      );

  const version = getInstalledAngularVersion(tree);
  const parsedVersion = parse(version);
  if (!parsedVersion) {
    throw new TypeError(`Invalid Version: ${version}`);
  }
  const { major, minor } = parsedVersion;

  const componentType = options.componentOptions.type
    ? names(options.componentOptions.type).className
    : '';
  const componentFileSuffix = options.componentOptions.type
    ? `.${options.componentOptions.type}`
    : '';

  const rootTsConfigFileName = getRootTsConfigFileName(tree);
  if (!rootTsConfigFileName) {
    throw new Error('Cannot find the root tsconfig file.');
  }

  const substitutions = {
    libName: options.libraryOptions.name,
    libFileName: options.libraryOptions.fileName,
    libClassName: libNames.className,
    libPropertyName: libNames.propertyName,
    unitTesting: options.libraryOptions.unitTestRunner !== UnitTestRunner.None,
    rootTsConfig: joinPathFragments(rootOffset, rootTsConfigFileName),
    skipModule: options.libraryOptions.skipModule,
    projectRoot: options.libraryOptions.projectRoot,
    routing: options.libraryOptions.routing,
    pathToComponent,
    importPath: options.libraryOptions.importPath,
    rootOffset,
    angularPeerDepVersion: `^${major}.${minor}.0`,
    componentType,
    componentFileSuffix,
    moduleTypeSeparator: options.libraryOptions.moduleTypeSeparator,
    tpl: '',
  };

  generateFiles(
    tree,
    joinPathFragments(__dirname, '../files/base'),
    options.libraryOptions.projectRoot,
    substitutions
  );

  if (options.libraryOptions.buildable && !options.libraryOptions.publishable) {
    updateJson(
      tree,
      joinPathFragments(options.libraryOptions.projectRoot, 'package.json'),
      (json) => ({ ...json, private: true })
    );
  }

  if (options.libraryOptions.useLibraryBuilder) {
    const { projectRoot } = options.libraryOptions;
    tree.delete(joinPathFragments(projectRoot, 'ng-package.json'));
    tree.delete(joinPathFragments(projectRoot, 'tsconfig.lib.prod.json'));
    updateJson(
      tree,
      joinPathFragments(projectRoot, 'package.json'),
      (json) => ({
        ...json,
        exports: { '.': './src/index.ts' },
      })
    );
    // The development configuration enables declaration maps. Production
    // follows the workspace tsconfig.
    updateJson(
      tree,
      joinPathFragments(projectRoot, 'tsconfig.lib.json'),
      (json) => {
        delete json.compilerOptions.declarationMap;
        return json;
      }
    );
  }

  if (options.libraryOptions.standalone) {
    generateFiles(
      tree,
      joinPathFragments(__dirname, '../files/standalone-components'),
      options.libraryOptions.projectRoot,
      substitutions
    );
  } else {
    generateFiles(
      tree,
      joinPathFragments(__dirname, '../files/ng-module'),
      options.libraryOptions.projectRoot,
      substitutions
    );

    if (options.libraryOptions.skipModule) {
      tree.delete(options.libraryOptions.modulePath);
    }
  }

  if (!options.libraryOptions.routing) {
    tree.delete(
      joinPathFragments(
        getProjectSourceRoot(project, tree),
        `lib/lib.routes.ts`
      )
    );
  }

  if (
    !options.libraryOptions.buildable &&
    !options.libraryOptions.publishable
  ) {
    tree.delete(joinPathFragments(project.root, `tsconfig.lib.prod.json`));
    tree.delete(joinPathFragments(project.root, `ng-package.json`));
    tree.delete(joinPathFragments(project.root, `package.json`));
  }
}
