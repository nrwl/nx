import {
  Tree,
  generateFiles,
  ensurePackage,
  type GeneratorCallback,
} from '@nx/devkit/generators';
import { offsetFromRoot } from '@nx/devkit/utils';
import { join } from 'path';
import { updateTsConfigFiles } from '../update-tsconfig-files';
import { nxVersion } from '../versions';
import { isExpoV53 } from '../version-utils';

export async function addJest(
  host: Tree,
  unitTestRunner: 'jest' | 'none',
  projectName: string,
  appProjectRoot: string,
  js: boolean | undefined,
  skipPackageJson: boolean | undefined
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
  });

  // Expo SDK 54+ (including 55) use the winter-runtime ImportMetaRegistry mock;
  // only SDK 53 needs the custom Jest resolver.
  const useModernJestSetup = !(await isExpoV53(host));

  // Overwrite the jest.config.ts file because react native needs to have special transform property
  // use preset from https://github.com/expo/expo/blob/main/packages/jest-expo/jest-preset.js
  // Workaround issue where Jest is not picking tyope node nor jest types from tsconfig by using <reference>.
  const configPath = `${appProjectRoot}/jest.config.${js ? 'js' : 'cts'}`;

  // For SDK 54+ (modern setup), we don't use the custom resolver - instead we mock ImportMetaRegistry in test-setup
  const resolverLine = useModernJestSetup
    ? ''
    : "resolver: require.resolve('./jest.resolver.js'),\n  ";

  const content = `/// <reference types="jest" />
/// <reference types="node" />
module.exports = {
  displayName: '${projectName}',
  ${resolverLine}preset: 'jest-expo',
  moduleFileExtensions: ['ts', 'js', 'html', 'tsx', 'jsx'],
  setupFilesAfterEnv: ['<rootDir>/src/test-setup.${js ? 'js' : 'ts'}'],
  moduleNameMapper: {
    '[.]svg$': '@nx/expo/plugins/jest/svg-mock'
  },
  transform: {
    '[.][jt]sx?$': [
      'babel-jest',
      {
        configFile: __dirname + '/.babelrc.js',
      },
    ],
    '^.+[.](bmp|gif|jpg|jpeg|mp4|png|psd|svg|webp|ttf|otf|m4v|mov|mp4|mpeg|mpg|webm|aac|aiff|caf|m4a|mp3|wav|html|pdf|obj)$': require.resolve(
      'jest-expo/src/preset/assetFileTransformer.js'
    ),
  },
  coverageDirectory: '${offsetFromRoot(
    appProjectRoot
  )}coverage/${appProjectRoot}'
};`;
  host.write(configPath, content);

  if (useModernJestSetup) {
    // For SDK 54+ (modern setup), generate test-setup with ImportMetaRegistry mock and structuredClone polyfill
    const testSetupPath = `${appProjectRoot}/src/test-setup.${
      js ? 'js' : 'ts'
    }`;
    const testSetupContent = `jest.mock('expo/src/winter/ImportMetaRegistry', () => ({
  ImportMetaRegistry: {
    get url() {
      return null;
    },
  },
}));

// Expo SDK 55+ installs lazy winter-runtime globals (fetch, URL, etc.) that
// require files Jest treats as "outside of the scope of the test code" in a
// monorepo. Replace them with the runtime's own globals so the lazy getters
// never fire during tests.
const defineGlobal = (name, value) => {
  try {
    Object.defineProperty(global, name, {
      value,
      configurable: true,
      writable: true,
    });
  } catch {
    // Ignore environments that don't allow redefining these globals.
  }
};
defineGlobal('fetch', globalThis.fetch);
defineGlobal('Headers', globalThis.Headers);
defineGlobal('Request', globalThis.Request);
defineGlobal('Response', globalThis.Response);
defineGlobal('FormData', globalThis.FormData);
defineGlobal('URL', globalThis.URL);
defineGlobal('URLSearchParams', globalThis.URLSearchParams);

if (typeof global.structuredClone === 'undefined') {
  global.structuredClone = (object) => JSON.parse(JSON.stringify(object));
}
`;
    host.write(testSetupPath, testSetupContent);
  } else {
    // For Expo v53, generate the Jest resolver file from template
    generateFiles(host, join(__dirname, 'files'), appProjectRoot, {
      projectName,
      coverageDirectory: `${offsetFromRoot(
        appProjectRoot
      )}coverage/${appProjectRoot}`,
      js,
    });

    // Update tsconfig files to handle jest.resolver.js properly (only for v53)
    updateTsConfigFiles(host, projectName, appProjectRoot);
  }

  return jestTask;
}
