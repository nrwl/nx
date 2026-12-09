import { GeneratorCallback, Tree } from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { addLintingToProject } from '@nx/js/internal';
import { NormalizedSchema } from './normalized-schema';

export async function addLintingToApplication(
  tree: Tree,
  options: NormalizedSchema
): Promise<GeneratorCallback> {
  return addLintingToProject(tree, {
    linter: options.linter,
    project: options.name,
    tsConfigPaths: [
      joinPathFragments(options.appProjectRoot, 'tsconfig.app.json'),
    ],
    unitTestRunner: options.unitTestRunner,
    enableTypedLinting: options.enableTypedLinting,
    rootProject: options.rootProject,
  });
}
