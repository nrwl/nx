import { addPlugin } from '@nx/devkit/internals/generators';
import {
  addDependenciesToPackageJson,
  GeneratorCallback,
  readNxJson,
  removeDependenciesFromPackageJson,
  runTasksInSerial,
  Tree,
  updateJson,
  updateNxJson,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { assertSupportedEslintVersion } from '../../utils/assert-supported-eslint-version';
import { nxVersion, versions } from '../../utils/versions';
import {
  determineEslintConfigFormat,
  findEslintFile,
  readFileOrThrow,
} from '../utils/eslint-file';
import { createNodes } from '../../plugins/plugin';
import { hasEslintPlugin } from '../utils/plugin';
import { extname } from 'path';

export interface LinterInitOptions {
  skipPackageJson?: boolean;
  keepExistingVersions?: boolean;
  updatePackageScripts?: boolean;
  // Internal option
  eslintConfigFormat?: 'mjs' | 'cjs';
}

function updateProductionFileset(tree: Tree, format: 'mjs' | 'cjs' = 'mjs') {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }

  if (nxJson.namedInputs?.production) {
    const productionFileSet = nxJson.namedInputs.production;
    productionFileSet.push('!{projectRoot}/.eslintrc.json');
    productionFileSet.push(`!{projectRoot}/eslint.config.${format}`);
    // Dedupe and set
    nxJson.namedInputs.production = Array.from(new Set(productionFileSet));
  }
  updateNxJson(tree, nxJson);
}

function updateVsCodeRecommendedExtensions(host: Tree) {
  if (!host.exists('.vscode/extensions.json')) {
    return;
  }

  updateJson(host, '.vscode/extensions.json', (json) => {
    json.recommendations = json.recommendations || [];
    const extension = 'dbaeumer.vscode-eslint';
    if (!json.recommendations.includes(extension)) {
      json.recommendations.push(extension);
    }
    return json;
  });
}

export async function initEsLint(
  tree: Tree,
  options: LinterInitOptions
): Promise<GeneratorCallback> {
  assertSupportedEslintVersion(tree);

  options.eslintConfigFormat ??= 'mjs';
  const hasPlugin = hasEslintPlugin(tree);
  const rootEslintFile = findEslintFile(tree);

  if (rootEslintFile) {
    const fileExtension = extname(rootEslintFile);
    if (fileExtension === '.mjs' || fileExtension === '.cjs') {
      options.eslintConfigFormat = fileExtension.slice(1) as 'mjs' | 'cjs';
    } else {
      options.eslintConfigFormat = determineEslintConfigFormat(
        readFileOrThrow(tree, rootEslintFile)
      );
    }
  }

  const graph = await createProjectGraphAsync();

  const lintTargetNames = [
    'lint',
    'eslint:lint',
    'eslint-lint',
    '_lint',
    '_eslint:lint',
    '_eslint-lint',
  ];

  if (rootEslintFile && !hasPlugin) {
    await addPlugin(
      tree,
      graph,
      '@nx/eslint/plugin',
      createNodes,
      {
        targetName: lintTargetNames,
      },
      options.updatePackageScripts ?? false
    );

    return () => {};
  }

  if (rootEslintFile) {
    return () => {};
  }

  updateProductionFileset(tree, options.eslintConfigFormat);

  updateVsCodeRecommendedExtensions(tree);

  await addPlugin(
    tree,
    graph,
    '@nx/eslint/plugin',
    createNodes,
    {
      targetName: lintTargetNames,
    },
    options.updatePackageScripts ?? false
  );

  const tasks: GeneratorCallback[] = [];
  if (!options.skipPackageJson) {
    const { eslintVersion } = versions(tree);
    tasks.push(removeDependenciesFromPackageJson(tree, ['@nx/eslint'], []));
    tasks.push(
      addDependenciesToPackageJson(
        tree,
        {},
        {
          '@nx/eslint': nxVersion,
          eslint: eslintVersion,
        },
        undefined,
        options.keepExistingVersions ?? true
      )
    );
  }

  return runTasksInSerial(...tasks);
}

export async function lintInitGenerator(
  tree: Tree,
  options: LinterInitOptions
) {
  return await initEsLint(tree, options);
}
