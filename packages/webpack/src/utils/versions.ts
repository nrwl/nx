import { join } from 'path';
import { type Tree } from '@nx/devkit/generators';
import {
  assertSupportedPackageVersion,
  getResolvedPackageVersion,
} from '@nx/devkit/internals/utils';
import { lt, major } from 'semver';

export const nxVersion = require(join('@nx/webpack', 'package.json')).version;

export const swcLoaderVersion = '^0.2.7';
export const tsLibVersion = '^2.3.0';

// Floor for the generator-level support check. The plugin's runtime code uses
// webpack 5-only APIs (e.g. `ids.HashedModuleIdsPlugin`, `webpack.sources`,
// `experiments.cacheUnaffected`), so webpack 5 is the supported floor.
export const minSupportedWebpackVersion = '5.0.0';

// Fresh-install versions written when the package is not already present.
// Capped: 5.111.0 breaks MF builds (webpack/webpack#22034). Lift once @module-federation/enhanced fixes it.
export const webpackVersion = '~5.110.0';
export const webpackDevServerVersion = '^6.1.0';
export const webpackCliVersion = '^7.0.0';

// React apps
export const reactRefreshWebpackPluginVersion = '^0.6.3';
export const svgrWebpackVersion = '^8.0.1';
export const reactRefreshVersion = '^0.10.0';

type WebpackDevServerVersions = {
  webpackDevServerVersion: string;
  reactRefreshWebpackPluginVersion: string;
};

const latestVersions: WebpackDevServerVersions = {
  webpackDevServerVersion,
  reactRefreshWebpackPluginVersion,
};

type CompatVersions = 5;
const versionMap: Record<CompatVersions, WebpackDevServerVersions> = {
  5: {
    webpackDevServerVersion: '^5.2.1',
    reactRefreshWebpackPluginVersion: '^0.5.7',
  },
};

// The first version of each package that supports webpack-dev-server 6.
// webpack-cli 5 and 6 don't declare support for it, so they count as below.
// Earlier Cypress versions reject it at runtime (https://github.com/cypress-io/cypress/issues/34259).
const WEBPACK_DEV_SERVER_6_FLOORS = {
  webpack: '5.101.0',
  'webpack-cli': '7.2.0',
  '@pmmmwh/react-refresh-webpack-plugin': '0.6.3',
  cypress: '16.4.0',
};

export function versions(tree: Tree): WebpackDevServerVersions {
  const webpackDevServer = getResolvedPackageVersion(
    tree,
    'webpack-dev-server'
  );
  if (webpackDevServer) {
    return major(webpackDevServer) < 6 ? versionMap[5] : latestVersions;
  }
  const declaresPackageBelowFloor = Object.entries(
    WEBPACK_DEV_SERVER_6_FLOORS
  ).some(([name, floor]) => {
    const version = getResolvedPackageVersion(tree, name);
    return !!version && lt(version, floor);
  });
  // React Refresh plugin 0.6 rejects @types/webpack 4, and 0.5 doesn't support
  // webpack-dev-server 6. Types 3 fit neither, so only 4 falls back.
  const webpackTypes = getResolvedPackageVersion(tree, '@types/webpack');
  const declaresWebpackTypes4 = !!webpackTypes && major(webpackTypes) === 4;
  return declaresPackageBelowFloor || declaresWebpackTypes4
    ? versionMap[5]
    : latestVersions;
}

export function assertSupportedWebpackVersion(tree: Tree): void {
  assertSupportedPackageVersion(tree, 'webpack', minSupportedWebpackVersion);
}
