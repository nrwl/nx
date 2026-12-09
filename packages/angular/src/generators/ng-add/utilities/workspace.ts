import type { NxJsonConfiguration } from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import {
  generateFiles,
  getProjects,
  readJson,
  readNxJson,
  updateJson,
  updateNxJson,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { lintInitGenerator } from '@nx/eslint';
import { setupRootEsLint } from '@nx/eslint/internal';
import {
  getRootTsConfigPathInTree,
  initGenerator as jsInitGenerator,
} from '@nx/js';
import { prettierVersion } from '@nx/js/internal';
import { angularDevkitVersion, nxVersion } from '../../../utils/versions';
import type { ProjectMigrator } from '../migrators';
import type { GeneratorOptions } from '../schema';
import type { WorkspaceRootFileTypesInfo } from './types';
import { join } from 'path';
import { isAlias, isScalar, isSeq, parseDocument, visit } from 'yaml';
import { deduceDefaultBase } from '@nx/devkit/internals/workspace';
import { toNewFormat } from '@nx/devkit/internals/generators';

export function validateWorkspace(tree: Tree): void {
  const errors: string[] = [];
  if (!tree.exists('package.json')) {
    errors.push('The "package.json" file could not be found.');
  }
  if (!tree.exists('angular.json')) {
    errors.push('The "angular.json" file could not be found.');
  }

  if (!errors.length) {
    return;
  }

  throw new Error(`The workspace cannot be migrated because of the following issues:

  - ${errors.join('\n  ')}`);
}

/**
 * The Angular CLI lists the workspace root in pnpm-workspace.yaml, which makes
 * Nx infer the root package.json as a project.
 */
export function removeRootFromPnpmWorkspace(tree: Tree): void {
  if (!tree.exists('pnpm-workspace.yaml')) {
    return;
  }

  const workspaceFile = parseDocument(
    tree.read('pnpm-workspace.yaml', 'utf-8') ?? ''
  );
  const packages = workspaceFile.get('packages');
  if (workspaceFile.errors.length > 0 || !isSeq(packages)) {
    return;
  }

  const isRoot = (item: unknown) => {
    const node = isAlias(item) ? item.resolve(workspaceFile) : item;
    return isScalar(node) && (node.value === '.' || node.value === './');
  };
  const removed = packages.items.filter(isRoot);
  if (removed.length === 0) {
    return;
  }
  const kept = packages.items.filter((item) => !removed.includes(item));

  // removing an entry also removes its anchor, so inline the aliases to it
  visit(workspaceFile, {
    Alias: (_, alias) => {
      const target = alias.resolve(workspaceFile);
      if (!isScalar(target) || !removed.includes(target)) {
        return undefined;
      }
      const value = workspaceFile.createNode(target.value);
      value.comment = alias.comment;
      value.commentBefore = alias.commentBefore;
      return value;
    },
  });

  // keep the list even when it's empty, pnpm <10.5 requires the field
  packages.items = kept;
  tree.write('pnpm-workspace.yaml', workspaceFile.toString());
}

export function createNxJson(
  tree: Tree,
  options: GeneratorOptions,
  defaultProject: string | undefined
): void {
  const targets = getWorkspaceCommonTargets(tree);

  writeJson<NxJsonConfiguration>(tree, 'nx.json', {
    defaultBase: options.defaultBase ?? deduceDefaultBase(),
    namedInputs: {
      sharedGlobals: [],
      default: ['{projectRoot}/**/*', 'sharedGlobals'],
      production: [
        'default',
        ...(targets.test
          ? [
              '!{projectRoot}/tsconfig.spec.json',
              '!{projectRoot}/**/*.spec.[jt]s',
              '!{projectRoot}/karma.conf.js',
            ]
          : []),
        ...(targets.lint
          ? [
              '!{projectRoot}/.eslintrc.json',
              '!{projectRoot}/eslint.config.cjs',
            ]
          : []),
      ].filter(Boolean),
    },
    targetDefaults: {
      build: {
        dependsOn: ['^build'],
        inputs: ['production', '^production'],
        cache: true,
      },
      ...(targets.test
        ? {
            test: {
              inputs: [
                'default',
                '^production',
                '{workspaceRoot}/karma.conf.js',
              ],
              cache: true,
            },
          }
        : {}),
      ...(targets.lint
        ? {
            lint: {
              inputs: [
                'default',
                '{workspaceRoot}/.eslintrc.json',
                '{workspaceRoot}/eslint.config.cjs',
              ],
              cache: true,
            },
          }
        : {}),
      ...(targets.e2e
        ? {
            e2e: {
              inputs: ['default', '^production'],
              cache: true,
            },
          }
        : {}),
    },
    defaultProject,
  });
}

function getWorkspaceCommonTargets(tree: Tree): {
  e2e: boolean;
  lint: boolean;
  test: boolean;
} {
  const targets = { e2e: false, lint: false, test: false };
  const projects = getProjects(tree);

  for (const [, project] of projects) {
    if (!targets.e2e && project.targets?.e2e) {
      targets.e2e = true;
    }
    if (!targets.lint && project.targets?.lint) {
      targets.lint = true;
    }
    if (!targets.test && project.targets?.test) {
      targets.test = true;
    }

    if (targets.e2e && targets.lint && targets.test) {
      return targets;
    }
  }

  return targets;
}

export function updateWorkspaceConfigDefaults(tree: Tree): void {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find the "nx.json" file.');
  }
  delete (nxJson as any).newProjectRoot;
  if (nxJson.cli) {
    delete (nxJson as any).defaultCollection;
  }
  updateNxJson(tree, nxJson);
}

export function updateRootTsConfig(tree: Tree): void {
  const rootTsConfigPath = getRootTsConfigPathInTree(tree);
  if (!rootTsConfigPath) {
    throw new Error('Cannot find the root TypeScript configuration file.');
  }
  const tsconfig = readJson(tree, rootTsConfigPath);
  tsconfig.compilerOptions.paths ??= {};
  tsconfig.compilerOptions.rootDir = '.';
  tsconfig.exclude = Array.from(
    new Set([...(tsconfig.exclude ?? []), 'node_modules', 'tmp'])
  );
  writeJson(tree, 'tsconfig.base.json', tsconfig);

  if (tree.exists('tsconfig.json')) {
    tree.delete('tsconfig.json');
  }
}

export function updatePackageJson(tree: Tree): void {
  updateJson(tree, 'package.json', (packageJson) => {
    packageJson.scripts = packageJson.scripts ?? {};
    Object.keys(packageJson.scripts).forEach((script) => {
      packageJson.scripts[script] = packageJson.scripts[script]
        .replace(/^ng /, 'nx ')
        .replace(/ ng /, ' nx ');
    });

    packageJson.devDependencies = packageJson.devDependencies ?? {};
    packageJson.dependencies = packageJson.dependencies ?? {};
    if (!packageJson.devDependencies['@angular/cli']) {
      packageJson.devDependencies['@angular/cli'] = angularDevkitVersion;
    }
    if (
      !packageJson.devDependencies['@nx/workspace'] &&
      !packageJson.devDependencies['@nrwl/workspace']
    ) {
      packageJson.devDependencies['@nx/workspace'] = nxVersion;
    }
    if (!packageJson.devDependencies['nx']) {
      packageJson.devDependencies['nx'] = nxVersion;
    }
    if (!packageJson.devDependencies['prettier']) {
      packageJson.devDependencies['prettier'] = prettierVersion;
    }

    return packageJson;
  });
}

export async function updateRootEsLintConfig(
  tree: Tree,
  existingEsLintConfig: any | undefined,
  unitTestRunner?: string
): Promise<void> {
  await lintInitGenerator(tree, {});

  if (!existingEsLintConfig) {
    // There was no eslint config in the root, so we set it up and use it as-is
    setupRootEsLint(tree, { unitTestRunner });
    return;
  }

  existingEsLintConfig.ignorePatterns = ['**/*'];
  if (!(existingEsLintConfig.plugins ?? []).includes('@nx')) {
    existingEsLintConfig.plugins = Array.from(
      new Set([...(existingEsLintConfig.plugins ?? []), '@nx'])
    );
  }
  existingEsLintConfig.overrides?.forEach(
    (override: { parserOptions?: { project?: unknown } }) => {
      if (!override.parserOptions?.project) {
        return;
      }

      delete override.parserOptions.project;
    }
  );
  // add the @nx/enforce-module-boundaries rule
  existingEsLintConfig.overrides = [
    ...(existingEsLintConfig.overrides ?? []),
    {
      files: ['*.ts', '*.tsx', '*.js', '*.jsx'],
      rules: {
        '@nx/enforce-module-boundaries': [
          'error',
          {
            enforceBuildableLibDependency: true,
            allow: [],
            depConstraints: [
              { sourceTag: '*', onlyDependOnLibsWithTags: ['*'] },
            ],
          },
        ],
      },
    },
  ];

  writeJson(tree, '.eslintrc.json', existingEsLintConfig);
}

export function cleanupEsLintPackages(tree: Tree): void {
  updateJson(tree, 'package.json', (json) => {
    if (json.devDependencies?.['@angular-eslint/builder']) {
      delete json.devDependencies['@angular-eslint/builder'];
    }
    if (json.dependencies?.['@angular-eslint/builder']) {
      delete json.dependencies['@angular-eslint/builder'];
    }
    if (json.devDependencies?.['@angular-eslint/schematics']) {
      delete json.devDependencies['@angular-eslint/schematics'];
    }
    if (json.dependencies?.['@angular-eslint/schematics']) {
      delete json.dependencies['@angular-eslint/schematics'];
    }

    return json;
  });
}

export async function createWorkspaceFiles(tree: Tree): Promise<void> {
  updateVsCodeRecommendedExtensions(tree);

  await jsInitGenerator(tree, { skipFormat: true });

  generateFiles(tree, join(__dirname, '../files/root'), '.', {
    tmpl: '',
    dot: '.',
    rootTsConfigPath: getRootTsConfigPathInTree(tree),
  });
}

export function createRootKarmaConfig(tree: Tree): void {
  generateFiles(
    tree,
    joinPathFragments(__dirname, '../files/root-karma'),
    '.',
    {
      tmpl: '',
    }
  );
}

export function getWorkspaceRootFileTypesInfo(
  tree: Tree,
  migrators: ProjectMigrator[]
): WorkspaceRootFileTypesInfo {
  const workspaceRootFileTypesInfo: WorkspaceRootFileTypesInfo = {
    eslint: false,
    karma: false,
  };

  if (tree.exists('.eslintrc.json')) {
    workspaceRootFileTypesInfo.eslint = true;
  }
  if (tree.exists('karma.conf.js')) {
    workspaceRootFileTypesInfo.karma = true;
  }

  if (workspaceRootFileTypesInfo.eslint && workspaceRootFileTypesInfo.karma) {
    return workspaceRootFileTypesInfo;
  }

  for (const migrator of migrators) {
    const projectInfo = migrator.getWorkspaceRootFileTypesInfo();
    workspaceRootFileTypesInfo.eslint =
      workspaceRootFileTypesInfo.eslint || projectInfo.eslint;
    workspaceRootFileTypesInfo.karma =
      workspaceRootFileTypesInfo.karma || projectInfo.karma;

    if (workspaceRootFileTypesInfo.eslint && workspaceRootFileTypesInfo.karma) {
      return workspaceRootFileTypesInfo;
    }
  }

  return workspaceRootFileTypesInfo;
}

export function updateVsCodeRecommendedExtensions(tree: Tree): void {
  const recommendations = [
    'nrwl.angular-console',
    'angular.ng-template',
    'dbaeumer.vscode-eslint',
    'esbenp.prettier-vscode',
  ];
  if (tree.exists('.vscode/extensions.json')) {
    updateJson(
      tree,
      '.vscode/extensions.json',
      (json: { recommendations?: string[] }) => {
        const existingRecommendations = json.recommendations || [];
        json.recommendations = existingRecommendations;
        recommendations.forEach((extension) => {
          if (!existingRecommendations.includes(extension)) {
            existingRecommendations.push(extension);
          }
        });

        return json;
      }
    );
  } else {
    writeJson(tree, '.vscode/extensions.json', {
      recommendations,
    });
  }
}

export function deleteAngularJson(tree: Tree): void {
  const projects = toNewFormat(readJson(tree, 'angular.json')).projects;
  if (!Object.keys(projects).length) {
    tree.delete('angular.json');
  }
}

export function deleteGitKeepFilesIfNotNeeded(tree: Tree): void {
  if (tree.children('apps').length > 1 && tree.exists('apps/.gitkeep')) {
    tree.delete('apps/.gitkeep');
  }
  if (tree.children('libs').length > 1 && tree.exists('libs/.gitkeep')) {
    tree.delete('libs/.gitkeep');
  }
}
