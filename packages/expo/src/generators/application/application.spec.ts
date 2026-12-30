import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  getProjects,
  readJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  expoApplicationGenerator,
  expoApplicationGeneratorInternal,
} from './application';

describe('app', () => {
  let appTree: Tree;
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    appTree = createTreeWithEmptyWorkspace();
    appTree.write('.gitignore', '');
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  it('should update workspace', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      displayName: 'myApp',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: false,
      unitTestRunner: 'none',
    });
    const projects = getProjects(appTree);

    expect(projects.get('my-app').root).toEqual('my-app');
  });

  it('should update nx.json', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      displayName: 'myApp',
      tags: 'one,two',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: false,
      unitTestRunner: 'none',
    });

    const projectConfiguration = readProjectConfiguration(appTree, 'my-app');
    expect(projectConfiguration).toMatchObject({
      tags: ['one', 'two'],
    });
  });

  it('should generate files', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      displayName: 'myApp',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: false,
      unitTestRunner: 'jest',
    });
    expect(appTree.exists('my-app/index.ts')).toBeTruthy();
    expect(appTree.exists('my-app/index.js')).toBeFalsy();
    expect(appTree.exists('my-app/src/app/_layout.tsx')).toBeTruthy();
    expect(appTree.exists('my-app/src/app/index.tsx')).toBeTruthy();
    expect(appTree.exists('my-app/src/app/App.tsx')).toBeFalsy();
    expect(appTree.exists('my-app/src/__tests__/index.spec.tsx')).toBeTruthy();

    const tsconfig = readJson(appTree, 'my-app/tsconfig.json');
    expect(tsconfig.extends).toEqual('../tsconfig.base.json');
    // bundler is the only moduleResolution valid and non-deprecated under both
    // TS 5.8 and 6.0 for this esm-family (module: esnext) config.
    expect(tsconfig.compilerOptions.moduleResolution).toEqual('bundler');

    expect(appTree.exists('my-app/eslint.config.mjs')).toBe(true);
  });

  it('should generate js files', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      displayName: 'myApp',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: true,
      unitTestRunner: 'jest',
    });
    expect(appTree.exists('my-app/index.js')).toBeTruthy();
    expect(appTree.exists('my-app/src/app/_layout.js')).toBeTruthy();
    expect(appTree.exists('my-app/src/app/index.js')).toBeTruthy();
    expect(appTree.exists('my-app/src/__tests__/index.spec.js')).toBeTruthy();
    expect(readJson(appTree, 'my-app/package.json').main).toEqual('index.js');

    const tsconfig = readJson(appTree, 'my-app/tsconfig.json');
    expect(tsconfig.extends).toEqual('../tsconfig.base.json');

    expect(appTree.exists('my-app/eslint.config.mjs')).toBe(true);
  });

  it('should generate test files and install test dependencies if unitTestRunner is jest', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: false,
      unitTestRunner: 'jest',
    });

    expect(appTree.exists('my-app/jest.config.cts')).toBeTruthy();
    expect(appTree.exists('my-app/src/__tests__/index.spec.tsx')).toBeTruthy();
    expect(appTree.exists('my-app/tsconfig.spec.json')).toBeTruthy();
    expect(readJson(appTree, 'my-app/tsconfig.json').references).toEqual(
      expect.arrayContaining([
        {
          path: './tsconfig.spec.json',
        },
      ])
    );
    const packageJson = readJson(appTree, 'package.json');
    expect(
      packageJson.devDependencies['@testing-library/react-native']
    ).toBeDefined();
    expect(packageJson.devDependencies['react-test-renderer']).toBeDefined();
    expect(packageJson.devDependencies['jest-expo']).toBeDefined();
  });

  it('should scaffold an Expo Router app', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      linter: 'eslint',
      e2eTestRunner: 'none',
      js: false,
      unitTestRunner: 'none',
      skipFormat: true,
    });

    expect(appTree.read('my-app/index.ts', 'utf-8')).toContain(
      "import 'expo-router/entry';"
    );
    expect(readJson(appTree, 'my-app/package.json').main).toEqual('index.ts');
    expect(readJson(appTree, 'my-app/app.json').expo.plugins).toContain(
      'expo-router'
    );
    expect(appTree.read('my-app/src/app/_layout.tsx', 'utf-8')).toContain(
      "from 'expo-router'"
    );
    expect(appTree.read('my-app/src/app/index.tsx', 'utf-8')).toContain(
      'export default Index;'
    );
  });

  it.each([
    [
      '~58.1.1',
      {
        'expo-router': '~58.0.34',
        'expo-linking': '~58.0.17',
        'expo-constants': '~58.0.16',
        'react-native-screens': '~4.30.1',
        'react-native-safe-area-context': '~5.11.1',
      },
    ],
    [
      '~54.0.0',
      {
        'expo-router': '~6.0.24',
        'expo-linking': '~8.0.12',
        'expo-constants': '~18.0.14',
        'react-native-screens': '~4.16.0',
        'react-native-safe-area-context': '~5.6.0',
      },
    ],
  ])(
    'should install Expo Router dependencies for expo %s',
    async (expoVersion, expected) => {
      updateJson(appTree, 'package.json', (json) => {
        json.dependencies = { ...json.dependencies, expo: expoVersion };
        return json;
      });

      await expoApplicationGenerator(appTree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'none',
        js: false,
        unitTestRunner: 'none',
        skipFormat: true,
      });

      expect(readJson(appTree, 'package.json').dependencies).toMatchObject(
        expected
      );
    }
  );

  it('should not generate test files or install test dependencies if unitTestRunner is none', async () => {
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      linter: 'eslint',
      e2eTestRunner: 'none',
      skipFormat: false,
      js: false,
      unitTestRunner: 'none',
    });

    expect(appTree.exists('my-app/jest.config.cts')).toBe(false);
    expect(appTree.exists('my-app/src/__tests__/index.spec.tsx')).toBe(false);
    expect(appTree.exists('my-app/tsconfig.spec.json')).toBe(false);
    expect(readJson(appTree, 'my-app/tsconfig.json').references).not.toEqual(
      expect.arrayContaining([
        {
          path: './tsconfig.spec.json',
        },
      ])
    );
    const packageJson = readJson(appTree, 'package.json');
    expect(packageJson.devDependencies['react-test-renderer']).toBeUndefined();
    expect(
      packageJson.devDependencies['@testing-library/react-native']
    ).toBeUndefined();
    expect(
      packageJson.devDependencies['@testing-library/jest-native']
    ).toBeUndefined();
    expect(packageJson.devDependencies['jest-expo']).toBeUndefined();
  });

  it('should not ignore "out-tsc" from eslint', async () => {
    process.env.ESLINT_USE_FLAT_CONFIG = 'false';
    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      linter: 'eslint',
      e2eTestRunner: 'none',
      js: false,
      unitTestRunner: 'none',
      skipFormat: true,
    });

    const eslintConfig = readJson(appTree, 'my-app/.eslintrc.json');
    expect(eslintConfig.ignorePatterns).not.toContain('**/out-tsc');
  });

  it('should not ignore "out-tsc" from eslint with flat config', async () => {
    appTree.write('eslint.config.mjs', 'export default [];');

    await expoApplicationGenerator(appTree, {
      directory: 'my-app',
      linter: 'eslint',
      e2eTestRunner: 'none',
      js: false,
      unitTestRunner: 'none',
      skipFormat: true,
    });

    const eslintConfig = appTree.read('my-app/eslint.config.mjs', 'utf-8');
    expect(eslintConfig).not.toContain('**/out-tsc');
  });

  it.each<[string, (tree: Tree) => void, 'eslint' | 'none', boolean]>([
    [
      'ESLint v9 is declared',
      (tree) => declareEslint(tree, '^9.39.0'),
      'eslint',
      true,
    ],
    [
      'ESLint v10 is declared',
      (tree) => declareEslint(tree, '^10.0.0'),
      'eslint',
      false,
    ],
    ['no ESLint is declared', () => {}, 'eslint', false],
    [
      'no ESLint is declared and the root config is eslintrc',
      (tree) => writeJson(tree, '.eslintrc.json', {}),
      'eslint',
      true,
    ],
    [
      'ESLint v9 is declared but the app does not use ESLint',
      (tree) => declareEslint(tree, '^9.39.0'),
      'none',
      false,
    ],
  ])(
    'should disable jsx-a11y/accessible-emoji in the welcome screen only when jsx-a11y is installed: %s',
    async (_, setup, linter, disabled) => {
      setup(appTree);

      await expoApplicationGenerator(appTree, {
        directory: 'my-app',
        linter,
        e2eTestRunner: 'none',
        js: false,
        unitTestRunner: 'none',
        skipFormat: true,
      });

      const [firstLine] = appTree
        .read('my-app/src/app/index.tsx', 'utf-8')
        .split('\n');
      expect(firstLine).toBe(
        disabled
          ? '/* eslint-disable jsx-a11y/accessible-emoji */'
          : "import React, { useRef, useState } from 'react';"
      );
    }
  );

  describe('playwright web server', () => {
    const plugin = '@nx/expo/plugin';

    it.each([
      {
        name: 'the default serve target',
        plugins: [{ plugin, options: { serveTargetName: 'serve' } }],
        command: 'npx nx run my-app:serve',
        url: 'http://localhost:8081',
      },
      {
        name: 'a port in the serve target defaults',
        plugins: [{ plugin, options: { serveTargetName: 'serve' } }],
        targetDefaults: { serve: { options: { port: 8082 } } },
        command: 'npx nx run my-app:serve',
        url: 'http://localhost:8082',
      },
      {
        name: 'a custom serve target name',
        plugins: [{ plugin, options: { serveTargetName: 'web' } }],
        command: 'npx nx run my-app:web',
        url: 'http://localhost:8081',
      },
      {
        name: 'a port in the custom serve target defaults',
        plugins: [{ plugin, options: { serveTargetName: 'web' } }],
        targetDefaults: { web: { options: { port: 9000 } } },
        command: 'npx nx run my-app:web',
        url: 'http://localhost:9000',
      },
      {
        name: 'the plugin registered as a string',
        plugins: [plugin],
        command: 'npx nx run my-app:serve',
        url: 'http://localhost:8081',
      },
      {
        name: 'the plugin registered without a serve target name',
        plugins: [{ plugin, options: {} }],
        command: 'npx nx run my-app:serve',
        url: 'http://localhost:8081',
      },
    ])(
      'matches the port of the CI target with $name',
      async ({ plugins, targetDefaults, command, url }) => {
        updateJson(appTree, 'nx.json', (json) => {
          json.plugins = plugins;
          if (targetDefaults) json.targetDefaults = targetDefaults;
          return json;
        });

        await expoApplicationGenerator(appTree, {
          directory: 'my-app',
          linter: 'none',
          e2eTestRunner: 'playwright',
          js: false,
          unitTestRunner: 'none',
          skipFormat: true,
        });

        const config = appTree.read(
          'my-app-e2e/playwright.config.mts',
          'utf-8'
        );
        expect(config).toContain(`command: '${command}'`);
        expect(config).toContain(`'${url}'`);
      }
    );
  });

  describe('detox', () => {
    beforeEach(() => {
      // Expo 54+ does not support detox, so we test with Expo 53
      updateJson(appTree, 'package.json', (json) => {
        json.dependencies = json.dependencies || {};
        json.dependencies['expo'] = '~53.0.0';
        return json;
      });
    });

    it('should create e2e app with directory', async () => {
      await expoApplicationGenerator(appTree, {
        name: 'my-app',
        directory: 'my-dir',
        linter: 'eslint',
        e2eTestRunner: 'detox',
        js: false,
        skipFormat: false,
        unitTestRunner: 'none',
      });

      expect(appTree.exists('my-dir-e2e/.detoxrc.json')).toBeTruthy();
      const detoxrc = appTree.read('my-dir-e2e/.detoxrc.json', 'utf-8');

      // Strip trailing commas
      const detoxrcJson = JSON.parse(
        detoxrc.replace(/(?<=(true|false|null|["\d}\]])\s*),(?=\s*[}\]])/g, '')
      );
      expect(detoxrcJson.apps).toEqual({
        'android.debug': {
          binaryPath:
            '../my-dir/android/app/build/outputs/apk/debug/app-debug.apk',
          build:
            'cd ../my-dir/android && ./gradlew assembleDebug assembleAndroidTest -DtestBuildType=debug',
          type: 'android.apk',
        },
        'android.local': {
          binaryPath: '../my-dir/dist/MyApp.apk',
          build:
            'npx nx run my-app:build --platform android --profile preview --wait --local --no-interactive --output=../my-dir/dist/MyApp.apk',
          type: 'android.apk',
        },
        'android.release': {
          binaryPath:
            '../my-dir/android/app/build/outputs/apk/release/app-release.apk',
          build:
            'cd ../my-dir/android && ./gradlew assembleRelease assembleAndroidTest -DtestBuildType=release',
          type: 'android.apk',
        },
        'ios.debug': {
          binaryPath:
            '../my-dir/ios/build/Build/Products/Debug-iphonesimulator/MyApp.app',
          build:
            "cd ../my-dir/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Debug -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
        'ios.local': {
          binaryPath: '../my-dir/dist/MyApp.app',
          build:
            'npx nx run my-app:build --platform ios --profile preview --wait --local --no-interactive --output=../my-dir/dist/MyApp.tar.gz',
          type: 'ios.app',
        },
        'ios.release': {
          binaryPath:
            '../my-dir/ios/build/Build/Products/Release-iphonesimulator/MyApp.app',
          build:
            "cd ../my-dir/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Release -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
      });
    });

    it('should create e2e app without directory', async () => {
      await expoApplicationGenerator(appTree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'detox',
        js: false,
        skipFormat: false,
        unitTestRunner: 'none',
      });

      expect(appTree.exists('my-app-e2e/.detoxrc.json')).toBeTruthy();
      const detoxrc = appTree.read('my-app-e2e/.detoxrc.json', 'utf-8');
      // Strip trailing commas
      const detoxrcJson = JSON.parse(
        detoxrc.replace(/(?<=(true|false|null|["\d}\]])\s*),(?=\s*[}\]])/g, '')
      );
      expect(detoxrcJson.apps).toEqual({
        'android.debug': {
          binaryPath:
            '../my-app/android/app/build/outputs/apk/debug/app-debug.apk',
          build:
            'cd ../my-app/android && ./gradlew assembleDebug assembleAndroidTest -DtestBuildType=debug',
          type: 'android.apk',
        },
        'android.local': {
          binaryPath: '../my-app/dist/MyApp.apk',
          build:
            'npx nx run my-app:build --platform android --profile preview --wait --local --no-interactive --output=../my-app/dist/MyApp.apk',
          type: 'android.apk',
        },
        'android.release': {
          binaryPath:
            '../my-app/android/app/build/outputs/apk/release/app-release.apk',
          build:
            'cd ../my-app/android && ./gradlew assembleRelease assembleAndroidTest -DtestBuildType=release',
          type: 'android.apk',
        },
        'ios.debug': {
          binaryPath:
            '../my-app/ios/build/Build/Products/Debug-iphonesimulator/MyApp.app',
          build:
            "cd ../my-app/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Debug -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
        'ios.local': {
          binaryPath: '../my-app/dist/MyApp.app',
          build:
            'npx nx run my-app:build --platform ios --profile preview --wait --local --no-interactive --output=../my-app/dist/MyApp.tar.gz',
          type: 'ios.app',
        },
        'ios.release': {
          binaryPath:
            '../my-app/ios/build/Build/Products/Release-iphonesimulator/MyApp.app',
          build:
            "cd ../my-app/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Release -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
      });
    });

    it('should create e2e app with display name', async () => {
      await expoApplicationGenerator(appTree, {
        directory: 'my-app',
        displayName: 'my app name',
        linter: 'eslint',
        e2eTestRunner: 'detox',
        js: false,
        skipFormat: false,
        unitTestRunner: 'none',
      });

      const projects = getProjects(appTree);
      expect(projects.get('my-app').root).toEqual('my-app');

      expect(appTree.exists('my-app-e2e/.detoxrc.json')).toBeTruthy();
      const detoxrc = appTree.read('my-app-e2e/.detoxrc.json', 'utf-8');
      // Strip trailing commas
      const detoxrcJson = JSON.parse(
        detoxrc.replace(/(?<=(true|false|null|["\d}\]])\s*),(?=\s*[}\]])/g, '')
      );
      expect(detoxrcJson.apps).toEqual({
        'android.debug': {
          binaryPath:
            '../my-app/android/app/build/outputs/apk/debug/app-debug.apk',
          build:
            'cd ../my-app/android && ./gradlew assembleDebug assembleAndroidTest -DtestBuildType=debug',
          type: 'android.apk',
        },
        'android.local': {
          binaryPath: '../my-app/dist/myappname.apk',
          build:
            'npx nx run my-app:build --platform android --profile preview --wait --local --no-interactive --output=../my-app/dist/myappname.apk',
          type: 'android.apk',
        },
        'android.release': {
          binaryPath:
            '../my-app/android/app/build/outputs/apk/release/app-release.apk',
          build:
            'cd ../my-app/android && ./gradlew assembleRelease assembleAndroidTest -DtestBuildType=release',
          type: 'android.apk',
        },
        'ios.debug': {
          binaryPath:
            '../my-app/ios/build/Build/Products/Debug-iphonesimulator/MyApp.app',
          build:
            "cd ../my-app/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Debug -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
        'ios.local': {
          binaryPath: '../my-app/dist/myappname.app',
          build:
            'npx nx run my-app:build --platform ios --profile preview --wait --local --no-interactive --output=../my-app/dist/myappname.tar.gz',
          type: 'ios.app',
        },
        'ios.release': {
          binaryPath:
            '../my-app/ios/build/Build/Products/Release-iphonesimulator/MyApp.app',
          build:
            "cd ../my-app/ios && xcodebuild -workspace MyApp.xcworkspace -scheme MyApp -configuration Release -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 15 Plus' -derivedDataPath ./build -quiet",
          type: 'ios.app',
        },
      });
    });
  });

  describe('TS solution setup', () => {
    let tree: Tree;

    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      tree.write('.gitignore', '');
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*', 'apps/*'];
        return json;
      });
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });
    });

    it('should add project references when using TS solution', async () => {
      await expoApplicationGenerator(tree, {
        directory: 'my-app',
        displayName: 'myApp',
        linter: 'eslint',
        e2eTestRunner: 'none',
        skipFormat: false,
        js: false,
        unitTestRunner: 'jest',
      });

      expect(readJson(tree, 'tsconfig.json').references).toMatchInlineSnapshot(`
        [
          {
            "path": "./my-app",
          },
        ]
      `);
      const packageJson = readJson(tree, 'my-app/package.json');
      expect(packageJson.name).toBe('@proj/my-app');
      expect(packageJson.nx).toBeUndefined();
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
          "main",
          "scripts",
          "dependencies",
        ]
      `);
      expect(readJson(tree, 'my-app/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "../tsconfig.base.json",
          "files": [],
          "include": [],
          "references": [
            {
              "path": "./tsconfig.app.json",
            },
            {
              "path": "./tsconfig.spec.json",
            },
          ],
        }
      `);
      expect(readJson(tree, 'my-app/tsconfig.app.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "react-jsx",
            "module": "esnext",
            "moduleResolution": "bundler",
            "noUnusedLocals": false,
            "outDir": "dist",
            "rootDir": "src",
            "tsBuildInfoFile": "dist/tsconfig.app.tsbuildinfo",
            "types": [
              "node",
            ],
          },
          "exclude": [
            "out-tsc",
            "dist",
            "**/*.test.ts",
            "**/*.spec.ts",
            "**/*.test.tsx",
            "**/*.spec.tsx",
            "**/*.test.js",
            "**/*.spec.js",
            "**/*.test.jsx",
            "**/*.spec.jsx",
            "src/test-setup.ts",
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
            "eslint.config.js",
            "eslint.config.cjs",
            "eslint.config.mjs",
          ],
          "extends": "../tsconfig.base.json",
          "files": [
            "../node_modules/@nx/expo/typings/svg.d.ts",
          ],
          "include": [
            "**/*.ts",
            "**/*.tsx",
            "**/*.js",
            "**/*.jsx",
            ".expo/types/**/*.ts",
            "expo-env.d.ts",
          ],
        }
      `);
      expect(readJson(tree, 'my-app/tsconfig.spec.json'))
        .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "react-jsx",
            "module": "esnext",
            "moduleResolution": "bundler",
            "noUnusedLocals": false,
            "outDir": "./out-tsc/jest",
            "types": [
              "jest",
              "node",
            ],
          },
          "extends": "../tsconfig.base.json",
          "files": [
            "src/test-setup.ts",
          ],
          "include": [
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.test.tsx",
            "src/**/*.spec.tsx",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/*.test.jsx",
            "src/**/*.spec.jsx",
            "src/**/*.d.ts",
          ],
          "references": [
            {
              "path": "./tsconfig.app.json",
            },
          ],
        }
      `);
    });

    it('should respect the provided name', async () => {
      await expoApplicationGenerator(tree, {
        directory: 'my-app',
        name: 'my-app',
        displayName: 'myApp',
        linter: 'eslint',
        e2eTestRunner: 'none',
        skipFormat: false,
        js: false,
        unitTestRunner: 'jest',
        useProjectJson: false,
      });

      const packageJson = readJson(tree, 'my-app/package.json');
      expect(packageJson.name).toBe('@proj/my-app');
      expect(packageJson.nx.name).toBe('my-app');
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
          "main",
          "scripts",
          "dependencies",
          "nx",
        ]
      `);

      expect(packageJson).toHaveProperty('dependencies.expo');
    });

    it('should default to package.json through the cli entry point', async () => {
      // generators.json registers the internal entry, so this is what `nx g` runs
      await expoApplicationGeneratorInternal(tree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'none',
        unitTestRunner: 'none',
        js: false,
        skipFormat: true,
      });

      expect(tree.exists('my-app/project.json')).toBeFalsy();
      expect(tree.exists('my-app/package.json')).toBeTruthy();
    });

    it('should generate project.json if useProjectJson is true', async () => {
      await expoApplicationGenerator(tree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'cypress',
        useProjectJson: true,
        unitTestRunner: 'none',
        js: false,
        skipFormat: true,
      });

      expect(tree.exists('my-app/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/my-app'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "@proj/my-app",
          "projectType": "application",
          "root": "my-app",
          "sourceRoot": "my-app/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(tree, 'my-app/package.json').nx).toBeUndefined();
      expect(tree.exists('my-app-e2e/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/my-app-e2e'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "implicitDependencies": [
            "@proj/my-app",
          ],
          "name": "@proj/my-app-e2e",
          "projectType": "application",
          "root": "my-app-e2e",
          "sourceRoot": "my-app-e2e/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(tree, 'my-app-e2e/package.json').nx).toBeUndefined();
    });

    it('should ignore "out-tsc" from eslint', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await expoApplicationGenerator(tree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'none',
        js: false,
        unitTestRunner: 'none',
        skipFormat: true,
      });

      const eslintConfig = readJson(tree, 'my-app/.eslintrc.json');
      expect(eslintConfig.ignorePatterns).toContain('**/out-tsc');
    });

    it('should ignore "out-tsc" from eslint with flat config', async () => {
      tree.write('eslint.config.mjs', 'export default [];');

      await expoApplicationGenerator(tree, {
        directory: 'my-app',
        linter: 'eslint',
        e2eTestRunner: 'none',
        js: false,
        unitTestRunner: 'none',
        skipFormat: true,
      });

      const eslintConfig = tree.read('my-app/eslint.config.mjs', 'utf-8');
      expect(eslintConfig).toContain('**/out-tsc');
    });
  });
});

function declareEslint(tree: Tree, version: string) {
  updateJson(tree, 'package.json', (json) => {
    json.devDependencies = { ...json.devDependencies, eslint: version };
    return json;
  });
}
