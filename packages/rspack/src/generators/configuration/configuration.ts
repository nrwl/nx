import {
  formatFiles,
  readProjectConfiguration,
  Tree,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { workspaceRoot } from '@nx/devkit/workspace';
import { relative } from 'path';
import {
  assertNoRemovedExecutorTargets,
  deleteWebpackConfig,
  determineFrameworkAndTarget,
  findExistingTargetsInProject,
  handleUnknownExecutors,
  handleUnsupportedUserProvidedTargets,
  UserProvidedTargetName,
  writeRspackConfigFile,
} from '../../utils/generator-utils';
import rspackInitGenerator from '../init/init';
import { ConfigurationSchema } from './schema';
import { getTsConfigBaseOptions } from '@nx/js/internal';
import { Framework } from '../init/schema';
import { assertSupportedRspackVersion } from '../../utils/assert-supported-rspack-version';

function projectIsRootProjectInStandaloneWorkspace(projectRoot: string) {
  return relative(workspaceRoot, projectRoot).length === 0;
}

function editTsConfig(
  tree: Tree,
  projectRoot: string,
  framework: Framework | undefined,
  relativePathToRootTsConfig: string
) {
  if (framework === 'react') {
    const json = {
      compilerOptions: {
        jsx: 'react-jsx',
        allowJs: false,
        allowSyntheticDefaultImports: true,
        strict: true,
      },
      files: [],
      include: [],
      references: [
        {
          path: './tsconfig.app.json',
        },
      ],
    } as any;

    // inline tsconfig.base.json into the project
    if (projectIsRootProjectInStandaloneWorkspace(projectRoot)) {
      json.compileOnSave = false;
      json.compilerOptions = {
        ...getTsConfigBaseOptions(tree),
        ...json.compilerOptions,
      };
      json.exclude = ['node_modules', 'tmp'];
    } else {
      json.extends = relativePathToRootTsConfig;
    }

    writeJson(tree, `${projectRoot}/tsconfig.json`, json);
  }
}

export async function configurationGenerator(
  tree: Tree,
  options: ConfigurationSchema
) {
  assertSupportedRspackVersion(tree);

  const task = await rspackInitGenerator(tree, {
    ...options,
  });
  const { targets, root } = readProjectConfiguration(tree, options.project);

  const { target, framework } = determineFrameworkAndTarget(
    tree,
    options,
    root,
    targets
  );
  options.framework = framework;
  options.target = target;

  let foundStylePreprocessorOptions: { includePaths?: string[] } | undefined;

  let buildTargetName = 'build';
  let serveTargetName = 'serve';

  if (!options.newProject) {
    const userProvidedTargetName: UserProvidedTargetName = {
      build: options.buildTarget,
      serve: options.serveTarget,
    };

    const {
      validFoundTargetName,
      projectContainsUnsupportedExecutor,
      userProvidedTargetIsUnsupported,
      alreadyHasNxRspackTargets,
    } = findExistingTargetsInProject(targets ?? {}, userProvidedTargetName);

    if (alreadyHasNxRspackTargets.build || alreadyHasNxRspackTargets.serve) {
      throw new Error(
        `The project ${options.project} has targets using the removed @nx/rspack executors.
        Please try a different project, or remove the existing targets
        and re-run this generator to reset the existing Rspack Configuration.
        `
      );
    }

    assertNoRemovedExecutorTargets(options.project, targets);

    if (!validFoundTargetName.build && projectContainsUnsupportedExecutor) {
      throw new Error(
        `The project ${options.project} cannot be converted to use Rspack.`
      );
    }

    if (
      !projectContainsUnsupportedExecutor &&
      !validFoundTargetName.build &&
      !validFoundTargetName.serve
    ) {
      await handleUnknownExecutors(options.project);
    }

    await handleUnsupportedUserProvidedTargets(
      userProvidedTargetIsUnsupported,
      userProvidedTargetName,
      validFoundTargetName,
      options.framework
    );

    /**
     * Once the user is at this stage, then they can go ahead and convert.
     */

    buildTargetName = validFoundTargetName.build ?? buildTargetName;
    serveTargetName = validFoundTargetName.serve ?? serveTargetName;

    // Not needed atm
    // if (projectType === 'application' && options.target !== 'node') {
    //   moveAndEditIndexHtml(tree, options, buildTargetName);
    // }

    foundStylePreprocessorOptions =
      targets?.[buildTargetName]?.options?.stylePreprocessorOptions;

    deleteWebpackConfig(
      tree,
      root,
      targets?.[buildTargetName]?.options?.webpackConfig
    );

    editTsConfig(
      tree,
      root,
      options.framework,
      joinPathFragments(offsetFromRoot(root), 'tsconfig.base.json')
    );
  }

  writeRspackConfigFile(tree, options, foundStylePreprocessorOptions);
  await formatFiles(tree);
  return task;
}

export default configurationGenerator;
