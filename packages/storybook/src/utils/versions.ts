import { getDependencyVersionFromPackageJson, type Tree } from '@nx/devkit';
import { getResolvedPackageVersion } from '@nx/devkit/internal';
import { coerce, intersects, lt, major, valid } from 'semver';
import { join } from 'path';

export const nxVersion = require(join('@nx/storybook', 'package.json')).version;
export const litVersion = '^2.6.1';
export const tsNodeVersion = '10.9.1';
export const tsLibVersion = '^2.3.0';

export const minSupportedStorybookVersion = '8.0.0';

// Fresh-install default. Latest supported major.
export const storybookVersion = '^11.0.2';
export const reactVersion = '^18.2.0';
export const viteVersion = '^6.3.0';
export const viteTsconfigPathsVersion = '~4.3.2';

export const coreJsVersion = '^3.36.1';

export const testRunnerVersion = '^0.24.0';
export const playwrightVersion = '^1.65.2';

type StorybookVersions = {
  storybookVersion: string;
  // Each test runner line supports a narrow window of storybook versions.
  // Storybook 11 dropped the test runner.
  testRunnerVersion: string | undefined;
};

type CompatVersions = 8 | 9 | 10 | 11;
const versionMap: Record<CompatVersions, StorybookVersions> = {
  8: { storybookVersion: '^8.6.19', testRunnerVersion: '^0.21.0' },
  9: { storybookVersion: '^9.1.21', testRunnerVersion: '^0.23.0' },
  10: { storybookVersion: '^10.6.2', testRunnerVersion },
  11: { storybookVersion, testRunnerVersion: undefined },
};

const latestVersions = versionMap[11];

// Storybook 11 dropped support for these packages below these versions, and
// its upgrade refuses to run while one of them is installed below it.
const storybook11MinimumVersions: Readonly<Record<string, string>> = {
  '@angular/core': '21.0.0',
  next: '15.0.0',
  preact: '10.9.0',
  react: '18.0.0',
  'react-dom': '18.0.0',
  svelte: '5.0.0',
  vue: '3.0.0',
  vite: '6.3.0',
};

// Storybook 11 checks it only for renderers that read types with TypeScript.
const storybook11MinimumTypeScriptVersion = '5.9.0';

export function versions(tree: Tree): StorybookVersions {
  const installedStorybookMajor = storybookMajorVersion(tree);
  if (installedStorybookMajor === undefined) {
    return supportsStorybook11(tree) ? latestVersions : versionMap[10];
  }
  const compat =
    versionMap[installedStorybookMajor as CompatVersions] ?? latestVersions;

  // 0.20 is the first runner line to declare a storybook peer, and it peers ^8.2.
  // Ranges that cannot reach 8.2 need 0.17, the earliest line built against 8.
  if (
    installedStorybookMajor === 8 &&
    !storybookVersionIntersects(tree, '>=8.2.0')
  ) {
    return { ...compat, testRunnerVersion: '^0.17.0' };
  }

  return compat;
}

function storybookVersionIntersects(tree: Tree, range: string): boolean {
  const installedVersion = getInstalledStorybookVersion(tree);
  if (!installedVersion) {
    return false;
  }

  try {
    return intersects(installedVersion, range);
  } catch {
    return false;
  }
}

export function storybookMajorVersion(tree?: Tree): number | undefined {
  if (tree && getDependencyVersionFromPackageJson(tree, 'storybook')) {
    const resolved = getResolvedPackageVersion(tree, 'storybook');
    if (resolved && valid(resolved)) {
      return major(resolved);
    }
  }
  const installedVersion = getInstalledStorybookVersion(tree);
  if (!installedVersion) {
    return undefined;
  }
  const coerced = coerce(installedVersion);
  return coerced ? major(coerced) : undefined;
}

function supportsStorybook11(tree: Tree): boolean {
  return Object.entries({
    ...storybook11MinimumVersions,
    typescript: storybook11MinimumTypeScriptVersion,
  }).every(([packageName, minimumVersion]) => {
    const version = getResolvedPackageVersion(tree, packageName);
    return version === null || !lt(version, minimumVersion);
  });
}

export function getInstalledStorybookVersion(tree?: Tree): string | undefined {
  if (tree) {
    const declared = getDependencyVersionFromPackageJson(tree, 'storybook');
    if (declared) {
      return declared;
    }
  }

  // Fall back to resolving from disk when no tree declaration is available.
  try {
    return require(join('storybook', 'package.json')).version;
  } catch {
    return undefined;
  }
}
