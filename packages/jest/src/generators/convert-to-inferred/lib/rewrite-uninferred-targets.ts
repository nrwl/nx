import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import {
  assertAcceptedOptions,
  assertOutputOptionsKept,
  isPlainPath,
  mappedConfigFileName,
  optionsFor,
  toProjectRelativePath,
  type MappableConfigOption,
  type TargetOptions,
  type UninferredTargetRewrite,
} from '@nx/devkit/internals/generators';
import { posix } from 'node:path';
import {
  jestConfigExtensions,
  jestConfigFileNamePatterns,
} from '../../../utils/config/config-file';

const executors = ['@nx/jest:jest', '@nrwl/jest:jest'];

// The removed executor set this on every run; @nx/jest/plugin sets the same value
const tsNodeCompilerOptions = JSON.stringify({
  moduleResolution: 'node10',
  module: 'commonjs',
  customConditions: null,
});

const isBoolean = (value: unknown) => typeof value === 'boolean';
const isPositiveInteger = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) > 0;

/**
 * The only options a rewritten target may set. Generators wrote jestConfig,
 * tsConfig, passWithNoTests, ci and codeCoverage. Jest 29 and 30 read the other
 * flags from --name=value as the values the executor passed to runCLI.
 */
const acceptedOptions = new Map<string, (value: unknown) => boolean>([
  ['jestConfig', isPlainPath],
  ['tsConfig', (value) => typeof value === 'string'],
  ['codeCoverage', isBoolean],
  ['bail', isBoolean],
  ['ci', isBoolean],
  ['detectOpenHandles', isBoolean],
  ['forceExit', isBoolean],
  ['logHeapUsage', isBoolean],
  ['passWithNoTests', isBoolean],
  ['runInBand', isBoolean],
  ['silent', isBoolean],
  ['maxWorkers', isPositiveInteger],
  ['testTimeout', isPositiveInteger],
]);

/**
 * @nx/jest/plugin infers a project's target from `jest.config.<ext>` in its
 * root, or from another config in its root through `configFiles`. A
 * target running any other config becomes an explicit command. A target whose
 * flags Jest's CLI rejects takes the explicit-command path, which refuses it.
 */
export const jestConfigRewrite: UninferredTargetRewrite = {
  executors,
  tool: 'Jest',
  isInferred: (
    tree: Tree,
    target: TargetConfiguration,
    project: ProjectConfiguration,
    targetName: string
  ) => {
    if (passesRunInBandWithMaxWorkers(target)) {
      return false;
    }
    const jestConfig = target.options?.jestConfig;
    return (
      !jestConfig ||
      isProjectRootJestConfig(jestConfig, project.root) ||
      mappedConfigFileName(
        tree,
        target,
        project,
        targetName,
        jestMappableConfig
      ) !== undefined
    );
  },
  toRunCommandsTarget,
};

export const jestMappableConfig: MappableConfigOption = {
  executors,
  option: 'jestConfig',
  patterns: jestConfigFileNamePatterns,
  // A workspace config that runs every project infers no project of its own
  infersDefaultTarget: (tree, projectRoot) =>
    jestConfigExtensions.some((ext) => {
      const path = posix.join(projectRoot, `jest.config.${ext}`);
      return (
        tree.exists(path) &&
        !tree.read(path, 'utf-8')?.includes('getJestProjectsAsync()')
      );
    }),
};

function isProjectRootJestConfig(jestConfig: string, projectRoot: string) {
  const path = posix.normalize(jestConfig);
  return jestConfigExtensions.some(
    (ext) => path === posix.join(projectRoot, `jest.config.${ext}`)
  );
}

// runCLI accepted this pair, but Jest's CLI rejects it
function passesRunInBandWithMaxWorkers(target: TargetConfiguration): boolean {
  return [undefined, ...Object.keys(target.configurations ?? {})].some(
    (name) => {
      const values = optionsFor(target, name);
      return values.runInBand === true && 'maxWorkers' in values;
    }
  );
}

// jestConfig becomes the command, and the executor never passed tsConfig to Jest
function toJestOptions({
  jestConfig: _jestConfig,
  tsConfig: _tsConfig,
  codeCoverage,
  ...flags
}: TargetOptions): TargetOptions {
  return codeCoverage === undefined
    ? flags
    : { ...flags, coverage: codeCoverage };
}

// The leading ./ is what the move generator rewrites for a root project
function jestCommand(jestConfig: string) {
  return `jest --config ${toProjectRelativePath(posix.normalize(jestConfig), '.')}`;
}

function toRunCommandsTarget(target: TargetConfiguration): TargetConfiguration {
  const { executor: _executor, options, configurations, ...rest } = target;
  const configurationNames = Object.keys(configurations ?? {});
  for (const values of [options, ...Object.values(configurations ?? {})]) {
    assertAcceptedOptions(values, acceptedOptions);
  }
  if (passesRunInBandWithMaxWorkers(target)) {
    throw new Error('Jest rejects runInBand with maxWorkers on its CLI.');
  }

  const rewritten: TargetConfiguration = {
    executor: 'nx:run-commands',
    ...rest,
    options: {
      command: jestCommand(options.jestConfig),
      // The executor ran from where nx started, usually the workspace root.
      // Set explicitly, so an nx:run-commands default's cwd can't apply.
      cwd: '.',
      env: { TS_NODE_COMPILER_OPTIONS: tsNodeCompilerOptions },
      ...toJestOptions(options),
    },
  };
  if (configurations) {
    rewritten.configurations = Object.fromEntries(
      configurationNames.map((name) => {
        const { jestConfig } = configurations[name];
        return [
          name,
          {
            ...(jestConfig ? { command: jestCommand(jestConfig) } : {}),
            ...toJestOptions(configurations[name]),
          },
        ];
      })
    );
  }
  assertOutputOptionsKept(target, rewritten);
  return rewritten;
}
