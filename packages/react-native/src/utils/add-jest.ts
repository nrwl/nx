import { GeneratorCallback, Tree, ensurePackage } from '@nx/devkit/generators';
import { offsetFromRoot } from '@nx/devkit/utils';
import { nxVersion } from './versions';

export async function addJest(
  host: Tree,
  unitTestRunner: 'jest' | 'none',
  projectName: string,
  appProjectRoot: string,
  js: boolean | undefined,
  skipPackageJson: boolean | undefined,
  runtimeTsconfigFileName: string
): Promise<GeneratorCallback> {
  if (unitTestRunner !== 'jest') {
    return () => {};
  }

  const { configurationGenerator } = ensurePackage<typeof import('@nx/jest')>(
    '@nx/jest',
    nxVersion
  );

  const jestTask = await configurationGenerator(host, {
    js,
    project: projectName,
    supportTsx: true,
    skipSerializers: true,
    setupFile: 'react-native',
    compiler: 'babel',
    skipPackageJson,
    skipFormat: true,
    runtimeTsconfigFileName,
  });

  // overwrite the jest.config.ts file because react native needs to have special transform property
  // Workaround issue where Jest is not picking tyope node nor jest types from tsconfig by using <reference>.
  const configPath = `${appProjectRoot}/jest.config.${js ? 'js' : 'cts'}`;
  const content = `/// <reference types="jest" />
/// <reference types="node" />
module.exports = {
  displayName: '${projectName}',
  preset: 'react-native',
  resolver: '@nx/jest/plugins/resolver',
  moduleFileExtensions: ['ts', 'js', 'html', 'tsx', 'jsx'],
  setupFilesAfterEnv: ['<rootDir>/src/test-setup.${js ? 'js' : 'ts'}'],
  moduleNameMapper: {
    '[.]svg$': '@nx/react-native/plugins/jest/svg-mock'
  },
  transform: {
    '^.+[.](js|ts|tsx)$': [
      'babel-jest',
      {
        configFile: __dirname + '/.babelrc.js',
      },
    ],
    '^.+[.](bmp|gif|jpg|jpeg|mp4|png|psd|svg|webp)$': require.resolve(
      'react-native/jest/assetFileTransformer.js'
    ),
  },
  transformIgnorePatterns: [
    'node_modules/(?!(.pnpm/.+/node_modules/)?(react-native|@react-native(-community)?)/)',
  ],
  coverageDirectory: '${offsetFromRoot(
    appProjectRoot
  )}coverage/${appProjectRoot}'
};`;
  host.write(configPath, content);

  return jestTask;
}
