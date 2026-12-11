import {
  getProjects,
  globAsync,
  readJson,
  type Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { joinPathFragments, logger } from '@nx/devkit/utils';
import {
  type ProjectConfiguration,
  type TargetConfiguration,
} from '@nx/devkit/workspace';
import { findPluginForConfigFile } from '@nx/devkit/internals/graph-plugins';
import { lt, valid } from 'semver';
import { parseStorybookFramework } from '../../../utils/utilities';
import { findCommandsContaining } from '../../../utils/command-references';
import {
  findStorybookVitestConfig,
  isViteBuilderFramework,
  minimumAddonVersion,
  setUpVitestAddon,
  vitestAddonName,
} from '../../../utils/vitest-addon';
import { getConfigFilePath } from '../../convert-to-inferred/lib/utils';
import {
  getProjectRootFromConfigPath,
  nameFromRoot,
  storybookConfigGlob,
} from '../../../utils/storybook-project-root';

export const testRunnerPackage = '@storybook/test-runner';

// Hooks such as `preVisit` and `postVisit` have no Vitest addon equivalent.
const testRunnerConfigFiles = [
  '.storybook/test-runner.ts',
  '.storybook/test-runner.js',
  '.storybook/test-runner.mts',
  '.storybook/test-runner.mjs',
  '.storybook/test-runner.cts',
  '.storybook/test-runner.cjs',
  'test-runner-jest.config.js',
];

export type ProjectConversion =
  | { kind: 'converted'; devDependencies: Record<string, string> }
  | { kind: 'skipped'; reason: string };

/**
 * Finds the projects with a `.storybook/main.*` config: those `getProjects`
 * lists, and the package.json directories the Storybook plugin infers.
 */
export async function getStorybookProjects(
  tree: Tree
): Promise<Map<string, ProjectConfiguration>> {
  const storybookProjects = new Map<string, ProjectConfiguration>();
  const listedRoots = new Set<string>();
  for (const [name, project] of getProjects(tree)) {
    listedRoots.add(project.root);
    // The glob below skips ignored files, which a listed project's targets
    // can still use.
    if (
      getConfigFilePath(tree, joinPathFragments(project.root, '.storybook'))
    ) {
      storybookProjects.set(name, project);
    }
  }
  for (const configFile of await globAsync(tree, [storybookConfigGlob])) {
    const root = getProjectRootFromConfigPath(configFile);
    if (listedRoots.has(root)) {
      continue;
    }
    // Like `getProjects`, ignore the `nx` field of a package.json outside the
    // package manager workspaces.
    const packageJsonPath = joinPathFragments(root, 'package.json');
    if (
      tree.exists(packageJsonPath) &&
      (await findPluginForConfigFile(tree, '@nx/storybook/plugin', configFile))
    ) {
      const name =
        readJson(tree, packageJsonPath).name ?? nameFromRoot(root) ?? root;
      storybookProjects.set(name, { root, name });
    }
  }
  return storybookProjects;
}

/**
 * Sets up `@storybook/addon-vitest` in the project and points the test runner
 * targets Nx generated at it. Leaves `@storybook/test-runner` installed.
 */
export function convertProject(
  tree: Tree,
  projectName: string,
  project: ProjectConfiguration
): ProjectConversion {
  const mainConfigPath = getConfigFilePath(
    tree,
    joinPathFragments(project.root, '.storybook')
  );
  const framework = mainConfigPath
    ? parseStorybookFramework(tree.read(mainConfigPath, 'utf-8')!)
    : undefined;
  if (!isViteBuilderFramework(framework)) {
    return {
      kind: 'skipped',
      reason: `@storybook/addon-vitest needs a Vite-based framework, and the project uses "${framework ?? 'an unknown framework'}". See https://storybook.js.org/docs/builders/vite#migrating-from-webpack`,
    };
  }

  const testRunnerConfig = testRunnerConfigFiles
    .map((file) => joinPathFragments(project.root, file))
    .find((file) => tree.exists(file));
  if (testRunnerConfig) {
    return {
      kind: 'skipped',
      reason: `"${testRunnerConfig}" configures the test runner. Move its setup to the Vitest addon by hand, then delete it.`,
    };
  }

  const localVitest = findProjectLocalPackage(tree, project.root, 'vitest');
  if (
    localVitest &&
    (!localVitest.version ||
      !valid(localVitest.version) ||
      lt(localVitest.version, '4.0.0'))
  ) {
    return {
      kind: 'skipped',
      reason: `@storybook/addon-vitest needs Vitest 4 or later, and the project's tests would run vitest ${localVitest.version ?? 'of an unknown version'} from "${localVitest.path}".`,
    };
  }

  const localAddon = findProjectLocalPackage(
    tree,
    project.root,
    vitestAddonName
  );
  if (
    localAddon &&
    (!localAddon.version ||
      !valid(localAddon.version) ||
      lt(localAddon.version, minimumAddonVersion))
  ) {
    return {
      kind: 'skipped',
      reason: `${vitestAddonName} applies ".storybook/preview" to the tests from version ${minimumAddonVersion}, and the project's tests would load ${vitestAddonName} ${localAddon.version ?? 'of an unknown version'} from "${localAddon.path}". Upgrade it to ${minimumAddonVersion} or later.`,
    };
  }

  const setup = setUpVitestAddon(tree, project.root);
  if (setup.kind === 'unsupported') {
    return { kind: 'skipped', reason: setup.reason };
  }

  replaceGeneratedTestRunnerTargets(tree, projectName, project);
  return { kind: 'converted', devDependencies: setup.devDependencies };
}

// The copy a command run in the project root resolves before the workspace
// root's, which the declared range covers.
function findProjectLocalPackage(
  tree: Tree,
  projectRoot: string,
  packageName: string
): { path: string; version: string | undefined } | undefined {
  for (const directory of ancestorDirectories(projectRoot)) {
    const path = joinPathFragments(directory, 'node_modules', packageName);
    const packageJsonPath = joinPathFragments(path, 'package.json');
    if (directory !== '' && tree.exists(packageJsonPath)) {
      const { version } = readJson(tree, packageJsonPath);
      return {
        path,
        version: typeof version === 'string' ? version : undefined,
      };
    }
  }
  return undefined;
}

// Storybook's upgrade blocks on the test runner when it is declared in any of
// these sections of a package.json at or above a Storybook project's root.
const testRunnerDependencySections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
] as const;

/** The package.json files that would make Storybook's upgrade block on the test runner. */
export function findTestRunnerManifests(
  tree: Tree,
  storybookProjects: Map<string, ProjectConfiguration>
): string[] {
  // The root manifest counts even when no project has a Storybook config.
  const manifests = new Set<string>(
    tree.exists('package.json') &&
      declaresTestRunner(readJson(tree, 'package.json'))
      ? ['package.json']
      : []
  );
  for (const project of storybookProjects.values()) {
    for (const directory of ancestorDirectories(project.root)) {
      const path = joinPathFragments(directory, 'package.json');
      if (tree.exists(path) && declaresTestRunner(readJson(tree, path))) {
        manifests.add(path);
      }
    }
  }
  return [...manifests];
}

export function removeTestRunner(tree: Tree, manifests: string[]): void {
  for (const path of manifests) {
    updateJson(tree, path, (packageJson) => {
      for (const section of testRunnerDependencySections) {
        delete packageJson[section]?.[testRunnerPackage];
      }
      return packageJson;
    });
  }
}

function declaresTestRunner(packageJson: Record<string, any>): boolean {
  return testRunnerDependencySections.some(
    (section) => packageJson[section]?.[testRunnerPackage] !== undefined
  );
}

// From the directory itself up to the workspace root, which is "".
export function ancestorDirectories(directory: string): string[] {
  const segments = directory
    .split('/')
    .filter((segment) => segment && segment !== '.');
  return segments
    .map((_, index) => segments.slice(0, segments.length - index).join('/'))
    .concat('');
}

/** The package.json files at the roots of the Storybook projects. */
export function getStorybookProjectManifests(
  storybookProjects: Map<string, ProjectConfiguration>
): string[] {
  return [...storybookProjects.values()].map((project) =>
    joinPathFragments(project.root, 'package.json')
  );
}

/**
 * Targets and package.json scripts whose commands mention `test-storybook`.
 * Some only run the target of that name, so the list is for the user to check.
 * Also reads the scripts of `testRunnerManifests` and of the Storybook
 * projects' package.json files, which `getProjects` may not list.
 */
export function findTestRunnerReferences(
  tree: Tree,
  storybookProjects: Map<string, ProjectConfiguration>,
  testRunnerManifests: string[]
): string[] {
  return findCommandsContaining(tree, 'test-storybook', [
    ...testRunnerManifests,
    ...getStorybookProjectManifests(storybookProjects),
  ]);
}

// Targets written before the plugin inferred `test-storybook` call the test
// runner's binary, which Storybook 11 removed.
function replaceGeneratedTestRunnerTargets(
  tree: Tree,
  projectName: string,
  project: ProjectConfiguration
) {
  const vitestConfig = findStorybookVitestConfig(
    (path) => tree.exists(path),
    project.root
  )!;
  let updated = false;
  for (const [targetName, target] of Object.entries(project.targets ?? {})) {
    if (!isGeneratedTestRunnerTarget(target, project.root)) {
      continue;
    }
    // The options configured the test runner. Settings such as `dependsOn`
    // apply to the Vitest run too.
    const { executor, command, options, ...settings } = target;
    project.targets![targetName] = {
      ...settings,
      command: `vitest run --config ${vitestConfig} --passWithNoTests`,
      options: { cwd: project.root },
    };
    updated = true;
    logger.info(
      `Updated the "${projectName}:${targetName}" target to run the Storybook interaction tests with Vitest.`
    );
  }
  if (updated) {
    updateProjectConfiguration(tree, projectName, project);
  }
}

// The command Nx generated: the runner with the project's config dir and an
// optional URL, which the Vitest config makes unnecessary. A rewrite would
// lose any other flag or config dir.
function isGeneratedTestRunnerCommand(
  command: string,
  projectRoot: string
): boolean {
  const configDirs = [
    `${projectRoot}/.storybook`,
    joinPathFragments(projectRoot, '.storybook'),
  ].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(
    `^test-storybook[ \\t]+(?:-c|--config-dir)(?:=|[ \\t]+)(?:${configDirs.join('|')})(?:[ \\t]+--url(?:=|[ \\t]+)[^\\s;&|<>()$\`'"\\\\]+)?$`
  ).test(command.trim());
}

function isGeneratedTestRunnerTarget(
  target: TargetConfiguration,
  projectRoot: string
): boolean {
  const { command: optionsCommand, ...otherOptions } = target.options ?? {};
  const command = target.command ?? optionsCommand;
  return (
    (target.executor === undefined || target.executor === 'nx:run-commands') &&
    typeof command === 'string' &&
    !(target.command && optionsCommand) &&
    isGeneratedTestRunnerCommand(command, projectRoot) &&
    Object.keys(otherOptions).length === 0 &&
    Object.keys(target.configurations ?? {}).length === 0
  );
}
