import {
  addDependenciesToPackageJson,
  readJson,
  type Tree,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { getInstalledStorybookVersion } from '../../../utils/utilities';
import { litVersion, viteVersion } from '../../../utils/versions';
import type { StorybookConfigureSchema } from '../schema';

export type EnsureDependenciesOptions = {
  uiFramework?: StorybookConfigureSchema['uiFramework'];
};

export function ensureDependencies(
  tree: Tree,
  options: EnsureDependenciesOptions
) {
  const storybookVersionToInstall = getInstalledStorybookVersion(tree);
  if (!storybookVersionToInstall) {
    throw new Error('Could not determine the installed Storybook version.');
  }
  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};

  const packageJson = readJson(tree, 'package.json');
  packageJson.dependencies ??= {};
  packageJson.devDependencies ??= {};

  if (options.uiFramework) {
    devDependencies[options.uiFramework] = storybookVersionToInstall;
    const isPnpm = detectPackageManager(tree.root) === 'pnpm';
    if (isPnpm) {
      // If it's pnpm, it needs the framework without the builder
      // as a dependency too (eg. @storybook/react)
      const matchResult = options.uiFramework?.match(
        /^@storybook\/([\w-]+?)(?:-(?:vite|webpack5|webpack))?$/
      );
      const uiFrameworkWithoutBuilder = matchResult
        ? `@storybook/${matchResult[1]}`
        : null;
      if (
        uiFrameworkWithoutBuilder &&
        uiFrameworkWithoutBuilder !== options.uiFramework
      ) {
        devDependencies[uiFrameworkWithoutBuilder] = storybookVersionToInstall;
      }
    }

    if (options.uiFramework === '@storybook/vue3-vite') {
      if (
        !packageJson.dependencies['@storybook/vue3'] &&
        !packageJson.devDependencies['@storybook/vue3']
      ) {
        devDependencies['@storybook/vue3'] = storybookVersionToInstall;
      }
    }

    if (options.uiFramework === '@storybook/angular') {
      if (
        !packageJson.dependencies['@angular/forms'] &&
        !packageJson.devDependencies['@angular/forms']
      ) {
        devDependencies['@angular/forms'] = '*';
      }
    }

    if (options.uiFramework === '@storybook/web-components-vite') {
      devDependencies['lit'] = litVersion;
    }

    if (options.uiFramework.endsWith('-vite')) {
      if (
        !packageJson.dependencies['vite'] &&
        !packageJson.devDependencies['vite']
      ) {
        devDependencies['vite'] = viteVersion;
      }
    }
  }

  return addDependenciesToPackageJson(
    tree,
    dependencies,
    devDependencies,
    undefined,
    true
  );
}
