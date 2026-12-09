import {
  addDependenciesToPackageJson,
  GeneratorCallback,
  runTasksInSerial,
  Tree,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { getResolvedPackageVersion } from '@nx/devkit/internals/utils';
import { LinterType } from '@nx/js';
import {
  addExtendsToLintConfig,
  addOverrideToLintConfig,
  addPredefinedConfigToFlatLintConfig,
  isEslintConfigSupported,
  lintConfigHasOverride,
  replaceOverridesInLintConfig,
  updateOverrideInLintConfig,
  useFlatConfig,
  versions,
} from '@nx/eslint/internal';
import type { Linter as EsLintLinter } from 'eslint';
import {
  eslintPluginVueVersion,
  vueEslintConfigPrettierVersion,
  vueEslintConfigTypescriptVersion,
  vueEslintParserVersion,
} from './versions';
import { addLintingToProject } from '@nx/js/internal';

export async function addLinting(
  host: Tree,
  options: {
    linter: LinterType;
    name: string;
    projectRoot: string;
    unitTestRunner?: 'vitest' | 'none';
    enableTypedLinting?: boolean;
    skipPackageJson?: boolean;
    rootProject?: boolean;
    projectName: string;
  },
  projectType: 'lib' | 'app'
) {
  const tasks: GeneratorCallback[] = [];
  tasks.push(
    await addLintingToProject(host, {
      oxlintPlugins: ['vue'],
      linter: options.linter,
      project: options.projectName,
      tsConfigPaths: [
        joinPathFragments(options.projectRoot, `tsconfig.${projectType}.json`),
      ],
      unitTestRunner: options.unitTestRunner,
      enableTypedLinting: options.enableTypedLinting,
      rootProject: options.rootProject,
      skipPackageJson: options.skipPackageJson,
    })
  );

  // Everything below configures ESLint — predefined configs, `extends`, ignore
  // entries — which have no equivalent in other linters.
  if (options.linter === 'eslint') {
    if (useFlatConfig(host)) {
    } else {
      const addExtendsTask = addExtendsToLintConfig(
        host,
        options.projectRoot,
        [
          getVueEssentialConfig(host),
          'eslint:recommended',
          '@vue/eslint-config-typescript',
          '@vue/eslint-config-prettier/skip-formatting',
        ].filter(Boolean)
      );
      tasks.push(addExtendsTask);
    }

    editEslintConfigFiles(host, options.projectRoot);

    const devDependencies: Record<string, string> = {
      '@vue/eslint-config-prettier': vueEslintConfigPrettierVersion,
      '@vue/eslint-config-typescript': vueEslintConfigTypescriptVersion,
      'eslint-plugin-vue': eslintPluginVueVersion,
      // eslint-plugin-vue v10 takes its parser as a peer dependency.
      'vue-eslint-parser': vueEslintParserVersion,
    };
    if (
      isEslintConfigSupported(host, options.projectRoot) &&
      useFlatConfig(host)
    ) {
      devDependencies['@typescript-eslint/parser'] =
        versions(host).typescriptESLintVersion;
    }

    if (!options.skipPackageJson) {
      const installTask = addDependenciesToPackageJson(
        host,
        {},
        devDependencies,
        undefined,
        true
      );
      tasks.push(installTask);
    }
  }

  return runTasksInSerial(...tasks);
}

// On eslint-plugin-vue 9, `essential` is the Vue 2 config; 10 renamed `vue3-essential` to `essential`.
function getVueEssentialConfig(tree: Tree): string {
  const version = getResolvedPackageVersion(
    tree,
    'eslint-plugin-vue',
    eslintPluginVueVersion
  );
  return version && Number(version.split('.')[0]) < 10
    ? 'plugin:vue/vue3-essential'
    : 'plugin:vue/essential';
}

function editEslintConfigFiles(tree: Tree, projectRoot: string) {
  const hasVueFiles = (
    o: EsLintLinter.ConfigOverride<EsLintLinter.RulesRecord>
  ) =>
    o.files &&
    (Array.isArray(o.files)
      ? o.files.some((f) => f.endsWith('*.vue'))
      : o.files.endsWith('*.vue'));
  const addVueFiles = (
    o: EsLintLinter.ConfigOverride<EsLintLinter.RulesRecord>
  ) => {
    if (!o.files) {
      o.files = ['*.vue'];
    } else if (Array.isArray(o.files)) {
      o.files.push('*.vue');
    } else {
      o.files = [o.files, '*.vue'];
    }
  };

  if (isEslintConfigSupported(tree, projectRoot)) {
    if (useFlatConfig(tree)) {
      addPredefinedConfigToFlatLintConfig(
        tree,
        projectRoot,
        'flat/recommended',
        { moduleName: 'vue', moduleImportPath: 'eslint-plugin-vue' }
      );
      // languageOptions is not present on eslintrc override, but it is for flat config
      const vueParserOverride = {
        files: ['**/*.vue'],
        languageOptions: {
          parserOptions: {
            parser: '@typescript-eslint/parser',
          },
        },
      };
      // This allows .vue files to be parsed
      addOverrideToLintConfig(tree, projectRoot, vueParserOverride);
      // Add an empty rules object to users know how to add/override rules
      addOverrideToLintConfig(tree, projectRoot, {
        files: ['*.ts', '*.tsx', '*.js', '*.jsx', '*.vue'],
        rules: { 'vue/multi-word-component-names': 'off' },
      });
    } else {
      if (
        lintConfigHasOverride(
          tree,
          projectRoot,
          (o) => !!o.parserOptions && !hasVueFiles(o),
          true
        )
      ) {
        updateOverrideInLintConfig(
          tree,
          projectRoot,
          (o) => !!o.parserOptions,
          (o) => {
            addVueFiles(o);
            return o;
          }
        );
      } else {
        replaceOverridesInLintConfig(tree, projectRoot, [
          {
            files: ['*.ts', '*.tsx', '*.js', '*.jsx', '*.vue'],
            rules: { 'vue/multi-word-component-names': 'off' },
          },
        ]);
      }
    }
  }

  // Edit root config too
  if (!isEslintConfigSupported(tree)) {
    return;
  }

  if (
    lintConfigHasOverride(
      tree,
      '',
      (o) => !!o.rules?.['@nx/enforce-module-boundaries'] && !hasVueFiles(o),
      true
    )
  ) {
    updateOverrideInLintConfig(
      tree,
      '',
      (o) => !!o.rules?.['@nx/enforce-module-boundaries'],
      (o) => {
        addVueFiles(o);
        return o;
      }
    );
  }
}
