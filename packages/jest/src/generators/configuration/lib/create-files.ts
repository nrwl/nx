import {
  generateFiles,
  readProjectConfiguration,
  Tree,
} from '@nx/devkit/generators';
import { offsetFromRoot } from '@nx/devkit/utils';
import { addSwcTestConfig, getTsConfigModuleResolution } from '@nx/js/internal';
import { join } from 'path';
import type { JestPresetExtension } from '../../../utils/config/config-file';
import { getInstalledJestMajorVersion } from '../../../utils/versions';
import { NormalizedJestProjectSchema } from '../schema';

export function createFiles(
  tree: Tree,
  options: NormalizedJestProjectSchema,
  presetExt: JestPresetExtension
) {
  const projectConfig = readProjectConfiguration(tree, options.project);

  // Detect Jest 30+ to use .cts config files (CommonJS TypeScript)
  // Treat null (version cannot be determined) as Jest 30+
  const jestMajorVersion = getInstalledJestMajorVersion(tree);
  const useCommonJsConfig = jestMajorVersion === null || jestMajorVersion >= 30;
  const useJsSyntax = useCommonJsConfig || !!options.js;

  const commonFilesFolder =
    options.setupFile === 'angular' ? '../files-angular' : '../files/common';

  let transformer: string;
  let transformerOptions: string | null = null;
  if (options.compiler === 'babel' || options.babelJest) {
    transformer = 'babel-jest';
  } else if (options.compiler === 'swc') {
    transformer = '@swc/jest';
    if (options.isTsSolutionSetup) {
      transformerOptions = 'swcJestConfig';
    } else if (options.supportTsx) {
      transformerOptions =
        "{ jsc: { parser: { syntax: 'typescript', tsx: true }, transform: { react: { runtime: 'automatic' } } } }";
    }
  } else {
    transformer = 'ts-jest';
    transformerOptions = "{ tsconfig: '<rootDir>/tsconfig.spec.json' }";
  }

  if (options.compiler === 'swc' && options.isTsSolutionSetup) {
    addSwcTestConfig(tree, projectConfig.root, 'es6', options.supportTsx);
  }

  const projectRoot = options.rootProject
    ? options.project
    : projectConfig.root;
  const rootOffset = offsetFromRoot(projectConfig.root);
  // jsdom is the default in the nx preset
  const testEnvironment =
    options.testEnvironment === 'none' || options.testEnvironment === 'jsdom'
      ? ''
      : options.testEnvironment;
  const coverageDirectory = options.isTsSolutionSetup
    ? `test-output/jest/coverage`
    : `${rootOffset}coverage/${projectRoot}`;

  const usesTsJestModuleSettings =
    !options.isTsSolutionSetup || transformer === 'ts-jest';
  const moduleResolution = usesTsJestModuleSettings
    ? getTsConfigModuleResolution(tree)
    : undefined;
  // ts-jest forces `moduleResolution: node10` on the CommonJS path for
  // TypeScript < 6, and node10 ignores package `exports`. Transpiling per file
  // keeps exports-only workspace libraries resolvable. See NXC-4591.
  const isolatedModules =
    options.isTsSolutionSetup &&
    transformer === 'ts-jest' &&
    moduleResolution === 'node10';
  // ts-jest drops `composite` and, with `isolatedModules`, compiles each test
  // file alone. TypeScript 6 then fails with TS5011 unless `rootDir` is set.
  const rootDir =
    options.isTsSolutionSetup && transformer === 'ts-jest' ? '.' : undefined;

  generateFiles(tree, join(__dirname, commonFilesFolder), projectConfig.root, {
    tmpl: '',
    ...options,
    testEnvironment,
    transformer,
    transformerOptions,
    js: useJsSyntax,
    rootProject: options.rootProject,
    projectRoot,
    offsetFromRoot: rootOffset,
    presetExt,
    coverageDirectory,
    extendedConfig: options.isTsSolutionSetup
      ? `${rootOffset}tsconfig.base.json`
      : './tsconfig.json',
    outDir: options.isTsSolutionSetup
      ? `./out-tsc/jest`
      : `${rootOffset}dist/out-tsc`,
    rootDir,
    module: usesTsJestModuleSettings ? 'commonjs' : undefined,
    moduleResolution,
    isolatedModules,
  });

  if (options.setupFile !== 'angular') {
    generateFiles(
      tree,
      join(
        __dirname,
        options.isTsSolutionSetup
          ? '../files/jest-config-ts-solution'
          : '../files/jest-config-non-ts-solution'
      ),
      projectConfig.root,
      {
        tmpl: '',
        ...options,
        testEnvironment,
        transformer,
        transformerOptions,
        js: useJsSyntax,
        rootProject: options.rootProject,
        offsetFromRoot: rootOffset,
        presetExt,
        coverageDirectory,
      }
    );
  }

  if (options.setupFile === 'none') {
    tree.delete(join(projectConfig.root, './src/test-setup.ts'));
  }

  const configPath = join(projectConfig.root, 'jest.config.ts');
  if (tree.exists(configPath)) {
    if (options.js) {
      tree.rename(configPath, join(projectConfig.root, 'jest.config.js'));
    } else if (useCommonJsConfig) {
      tree.rename(configPath, join(projectConfig.root, 'jest.config.cts'));
    }
  }
}
