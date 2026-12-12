import {
  addDependenciesToPackageJson,
  GeneratorCallback,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { ProjectConfiguration } from '@nx/devkit/workspace';
import { dirname, extname } from 'path';
import {
  determineEslintConfigFormat,
  findEslintFile,
  isEslintConfigSupported,
  readFileOrThrow,
} from '../utils/eslint-file';
import {
  getGlobalEsLintConfiguration,
  getGlobalFlatEslintConfiguration,
} from './global-eslint-config';
import { useFlatConfig } from '../../utils/flat-config';
import { nxVersion, versions } from '../../utils/versions';
import {
  addBlockToFlatConfigExport,
  addImportToFlatConfig,
  generateSpreadElement,
  removeCompatExtends,
  removePlugin,
  removePredefinedConfigs,
} from '../utils/flat-config/ast-utils';
import { hasEslintPlugin } from '../utils/plugin';
import { ESLINT_CONFIG_FILENAMES } from '../../utils/config-file';

export function migrateConfigToMonorepoStyle(
  projects: ProjectConfiguration[],
  tree: Tree,
  unitTestRunner: string | undefined,
  eslintConfigFormat: 'mjs' | 'cjs',
  keepExistingVersions?: boolean
): GeneratorCallback {
  const rootEslintConfig = findEslintFile(tree);
  let skipCleanup = false;

  if (rootEslintConfig) {
    // We do not want to mix the formats
    const fileExtension = extname(rootEslintConfig);
    if (fileExtension === '.mjs' || fileExtension === '.cjs') {
      eslintConfigFormat = fileExtension.slice(1) as 'mjs' | 'cjs';
    } else {
      eslintConfigFormat = determineEslintConfigFormat(
        readFileOrThrow(tree, rootEslintConfig)
      );
    }
  }

  if (
    rootEslintConfig?.match(/\.base\./) &&
    !projects.some((p) => p.root === '.')
  ) {
    // if the migration has been run already, we need to rename the base config
    // and only update the extends paths
    tree.rename(rootEslintConfig, rootEslintConfig.replace('.base.', '.'));
    skipCleanup = true;
  } else {
    if (useFlatConfig(tree)) {
      // we need this for the compat
      const { eslintVersion } = versions(tree);
      addDependenciesToPackageJson(
        tree,
        {},
        {
          '@eslint/js': eslintVersion,
        },
        undefined,
        keepExistingVersions ?? true
      );
      tree.write(
        tree.exists(`eslint.config.${eslintConfigFormat}`)
          ? `eslint.base.config.${eslintConfigFormat}`
          : `eslint.config.${eslintConfigFormat}`,
        getGlobalFlatEslintConfiguration(eslintConfigFormat)
      );
    } else {
      const eslintFile = findEslintFile(tree, '.');
      writeJson(
        tree,
        eslintFile ? '.eslintrc.base.json' : '.eslintrc.json',
        getGlobalEsLintConfiguration(unitTestRunner)
      );
    }
  }

  // update extends in all projects' eslint configs
  projects.forEach((project) => {
    let eslintFile: string | undefined;

    if (hasEslintPlugin(tree)) {
      // If `@nx/eslint/plugin` is used, match any of the known config files.
      for (const f of ESLINT_CONFIG_FILENAMES) {
        if (tree.exists(joinPathFragments(project.root, f))) {
          eslintFile = f;
          break;
        }
      }
    }

    if (eslintFile) {
      const projectEslintPath = joinPathFragments(project.root, eslintFile);
      if (skipCleanup && rootEslintConfig) {
        const content = readFileOrThrow(tree, projectEslintPath);
        tree.write(
          projectEslintPath,
          content.replace(
            rootEslintConfig,
            rootEslintConfig.replace('.base.', '.')
          )
        );
      } else {
        migrateEslintFile(projectEslintPath, tree);
      }
    }
  });

  return addDependenciesToPackageJson(
    tree,
    {},
    {
      '@nx/eslint-plugin': nxVersion,
    },
    undefined,
    keepExistingVersions ?? true
  );
}

function migrateEslintFile(projectEslintPath: string, tree: Tree) {
  const baseFile = findEslintFile(tree);
  if (isEslintConfigSupported(tree)) {
    if (useFlatConfig(tree)) {
      let config = readFileOrThrow(tree, projectEslintPath);
      // remove @nx plugin
      config = removePlugin(config, '@nx', '@nx/eslint-plugin-nx');

      // if base config is cjs, we will need to import it using async import

      config = addImportToFlatConfig(
        config,
        'baseConfig',
        `${offsetFromRoot(dirname(projectEslintPath))}${baseFile}`
      );
      config = addBlockToFlatConfigExport(
        config,
        generateSpreadElement('baseConfig'),
        { insertAtTheEnd: false }
      );
      // cleanup file extends
      config = removeCompatExtends(config, [
        'plugin:@nx/typescript',
        'plugin:@nx/javascript',
      ]);
      config = removePredefinedConfigs(config, '@nx/eslint-plugin', 'nx', [
        'flat/base',
        'flat/typescript',
        'flat/javascript',
      ]);
      tree.write(projectEslintPath, config);
    } else {
      updateJson(tree, projectEslintPath, (json) => {
        // we have a new root now
        delete json.root;
        // remove nrwl/nx plugins
        if (json.plugins) {
          json.plugins = json.plugins.filter((p: string) => p !== '@nx');
          if (json.plugins.length === 0) {
            delete json.plugins;
          }
        }
        // add extends
        json.extends = json.extends || [];

        // ensure extends is an array
        if (typeof json.extends === 'string') {
          json.extends = [json.extends];
        }

        const pathToRootConfig = `${offsetFromRoot(
          dirname(projectEslintPath)
        )}${baseFile}`;
        if (json.extends.indexOf(pathToRootConfig) === -1) {
          json.extends.push(pathToRootConfig);
        }
        // cleanup overrides
        if (json.overrides) {
          json.overrides.forEach((override: { extends?: string[] }) => {
            if (override.extends) {
              override.extends = override.extends.filter(
                (ext: string) =>
                  ext !== 'plugin:@nx/typescript' &&
                  ext !== 'plugin:@nx/javascript'
              );
              if (override.extends.length === 0) {
                delete override.extends;
              }
            }
          });
        }
        return json;
      });
    }
    return;
  }
  if (
    projectEslintPath.endsWith('.yml') ||
    projectEslintPath.endsWith('.yaml')
  ) {
    console.warn('YAML eslint config is not supported yet for migration');
  }
  if (projectEslintPath.endsWith('.js') || projectEslintPath.endsWith('.cjs')) {
    console.warn('JS eslint config is not supported yet for migration');
  }
}
