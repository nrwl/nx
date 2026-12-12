import type { Tree } from '@nx/devkit/generators';
import { addBuildTargetDefaults } from '@nx/devkit/internals/generators';
import { addProjectConfiguration } from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { addReleaseConfigForNonTsSolution } from '@nx/js/internal';
import type { AngularProjectConfiguration } from '../../../utils/types';
import type { NormalizedSchema } from './normalized-schema';

export async function addProject(
  tree: Tree,
  libraryOptions: NormalizedSchema['libraryOptions']
) {
  const project: AngularProjectConfiguration & {
    targets: NonNullable<AngularProjectConfiguration['targets']>;
  } = {
    name: libraryOptions.name,
    root: libraryOptions.projectRoot,
    sourceRoot: joinPathFragments(libraryOptions.projectRoot, 'src'),
    prefix: libraryOptions.prefix,
    tags: libraryOptions.parsedTags,
    projectType: 'library',
    targets: {},
  };

  if (libraryOptions.useLibraryBuilder) {
    addBuildTargetDefaults(tree, '@nx/angular:library');

    project.targets.build = {
      executor: '@nx/angular:library',
      outputs: ['{options.outputPath}'],
      options: {
        tsConfig: `${libraryOptions.projectRoot}/tsconfig.lib.json`,
        outputPath: joinPathFragments('dist', libraryOptions.projectRoot),
        compilationMode: libraryOptions.compilationMode,
      },
      configurations: {
        production: {},
        development: { compilationMode: 'full', declarationMap: true },
      },
      defaultConfiguration: 'production',
    };
  } else if (libraryOptions.buildable || libraryOptions.publishable) {
    const executor = libraryOptions.publishable
      ? '@nx/angular:package'
      : '@nx/angular:ng-packagr-lite';

    addBuildTargetDefaults(tree, executor);

    project.targets.build = {
      executor,
      outputs: ['{workspaceRoot}/dist/{projectRoot}'],
      options: {
        project: `${libraryOptions.projectRoot}/ng-package.json`,
        tsConfig: `${libraryOptions.projectRoot}/tsconfig.lib.json`,
      },
      configurations: {
        production: {
          tsConfig: `${libraryOptions.projectRoot}/tsconfig.lib.prod.json`,
        },
        development: {},
      },
      defaultConfiguration: 'production',
    };
  }

  if (libraryOptions.publishable) {
    await addReleaseConfigForNonTsSolution(tree, libraryOptions.name, project);
  }

  addProjectConfiguration(tree, libraryOptions.name, project);
  return project;
}
