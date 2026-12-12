import { ProjectConfiguration } from '@nx/devkit/workspace';
import {
  Tree,
  generateFiles,
  readJson,
  readProjectConfiguration,
  updateJson,
} from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { getRelativePathToRootTsConfig } from '@nx/js';
import {
  getTsConfigModuleResolution,
  isEsmProject,
  isUsingTsSolutionSetup,
} from '@nx/js/internal';
import { join } from 'path';

export interface CypressBaseSetupSchema {
  project: string;
  /**
   * directory from the projectRoot where cypress files will be generated
   * default is `cypress`
   * */
  directory?: string;
  js?: boolean;
  jsx?: boolean;
  /**
   * When set, the generated `cypress.config` includes the e2e preset inline so
   * a fresh config is complete on first write - no post-hoc AST merge or
   * overwrite. Omit for a bare `defineConfig({})` (e.g. component testing,
   * which merges in its own `component` block afterwards).
   */
  e2ePreset?: {
    /**
     * NxCypressE2EPresetOptions rendered by `renderE2EPresetOptions`: indented
     * JSON, except for values the config picks at runtime from `CI`.
     */
    presetOptions: string;
    /** A JS expression rendered by `renderE2EPresetOptions`, not a bare URL. */
    baseUrl?: string;
  };
}

export function addBaseCypressSetup(
  tree: Tree,
  options: CypressBaseSetupSchema
) {
  const projectConfig = readProjectConfiguration(tree, options.project);

  if (
    tree.exists(joinPathFragments(projectConfig.root, 'cypress.config.ts')) ||
    tree.exists(joinPathFragments(projectConfig.root, 'cypress.config.js'))
  ) {
    return;
  }

  const opts = normalizeOptions(tree, projectConfig, options);
  const isUsingTsSolutionConfig = isUsingTsSolutionSetup(tree);
  const templateVars = {
    ...opts,
    jsx: !!opts.jsx,
    offsetFromRoot: offsetFromRoot(projectConfig.root),
    offsetFromProjectRoot: opts.hasTsConfig ? opts.offsetFromProjectRoot : '',
    tsConfigPath:
      // TS solution setup should always extend from tsconfig.base.json to use shared compilerOptions, the project's tsconfig.json will not have compilerOptions.
      isUsingTsSolutionConfig
        ? getRelativePathToRootTsConfig(
            tree,
            opts.hasTsConfig
              ? joinPathFragments(projectConfig.root, opts.directory)
              : // If an existing tsconfig.json file does not exist, then cypress tsconfig will be moved to the project root.
                projectConfig.root
          )
        : opts.hasTsConfig
          ? `${opts.offsetFromProjectRoot}tsconfig.json`
          : getRelativePathToRootTsConfig(tree, projectConfig.root),
    linter: isEslintInstalled(tree) ? 'eslint' : 'none',
    ext: '',
    moduleResolution: getTsConfigModuleResolution(tree),
    // The config-*-* templates use `import.meta.url` (ESM) / `__filename`
    // (CJS) - the shape base-setup already selects below - so the e2e preset is
    // rendered correctly for the module system without any AST parsing.
    e2ePreset: !!options.e2ePreset,
    presetOptions: options.e2ePreset?.presetOptions ?? '',
    baseUrl: options.e2ePreset?.baseUrl ?? '',
  };

  generateFiles(
    tree,
    join(__dirname, 'files/common'),
    projectConfig.root,
    templateVars
  );

  generateFiles(
    tree,
    isUsingTsSolutionConfig
      ? join(__dirname, 'files/tsconfig/ts-solution')
      : join(__dirname, 'files/tsconfig/non-ts-solution'),
    projectConfig.root,
    templateVars
  );

  const isEsm = isEsmProject(tree, projectConfig.root);
  if (options.js) {
    generateFiles(
      tree,
      join(__dirname, isEsm ? 'files/config-js-esm' : 'files/config-js-cjs'),
      projectConfig.root,
      templateVars
    );
  } else {
    generateFiles(
      tree,
      join(__dirname, isEsm ? 'files/config-ts-esm' : 'files/config-ts-cjs'),
      projectConfig.root,
      templateVars
    );
  }

  if (opts.hasTsConfig) {
    updateJson(
      tree,
      joinPathFragments(projectConfig.root, 'tsconfig.json'),
      (json) => {
        // tsconfig doesn't have references so it shouldn't add them
        // like in the case of nextjs apps.
        if (!json.references) {
          return json;
        }

        const tsconfigPath = `./${opts.directory}/tsconfig.json`;

        if (
          !json.references.some(
            (ref: { path: string }) => ref.path === tsconfigPath
          )
        ) {
          json.references.push({
            path: tsconfigPath,
          });
        }
        return json;
      }
    );
  } else {
    tree.rename(
      joinPathFragments(projectConfig.root, opts.directory, 'tsconfig.json'),
      joinPathFragments(projectConfig.root, 'tsconfig.json')
    );
  }
}

function normalizeOptions(
  tree: Tree,
  projectConfig: ProjectConfiguration,
  options: CypressBaseSetupSchema
) {
  options.directory ??= 'cypress';

  const offsetFromProjectRoot = options.directory
    .split('/')
    .map((_) => '..')
    .join('/');

  const hasTsConfig = tree.exists(
    joinPathFragments(projectConfig.root, 'tsconfig.json')
  );

  return {
    ...options,
    directory: options.directory,
    projectConfig,
    offsetFromProjectRoot: `${offsetFromProjectRoot}/`,
    hasTsConfig,
  };
}

function isEslintInstalled(tree: Tree): boolean {
  const { dependencies, devDependencies } = readJson(tree, 'package.json');
  return !!(dependencies?.eslint || devDependencies?.eslint);
}
