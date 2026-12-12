import {
  addDependenciesToPackageJson,
  formatFiles,
  runTasksInSerial,
  type Tree,
} from '@nx/devkit/generators';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/workspace';
import { logger } from '@nx/devkit/utils';
import { assertSupportedStorybookVersion } from '../../utils/assert-supported-storybook-version';
import { storybookMajorVersion } from '../../utils/utilities';
import {
  convertProject,
  findTestRunnerManifests,
  findTestRunnerReferences,
  getStorybookProjects,
  testRunnerPackage,
} from './lib/convert-project';
import type { Schema } from './schema';

export async function convertToVitestAddonGenerator(
  tree: Tree,
  options: Schema
) {
  assertSupportedStorybookVersion(tree);
  const storybookMajor = storybookMajorVersion(tree);
  if (storybookMajor === undefined || storybookMajor < 10) {
    throw new Error(
      'Converting to @storybook/addon-vitest needs Storybook 10 or later. Run "nx g @nx/storybook:migrate-10" first.'
    );
  }

  const storybookProjects = await getStorybookProjects(tree);
  if (options.project && !storybookProjects.has(options.project)) {
    throw new Error(
      `The project "${options.project}" has no Storybook configuration.`
    );
  }
  const projectsToConvert = options.project
    ? [options.project]
    : [...storybookProjects.keys()];

  const devDependencies: Record<string, string> = {};
  let convertedCount = 0;
  const skipped: string[] = [];
  for (const projectName of projectsToConvert) {
    const result = convertProject(
      tree,
      projectName,
      storybookProjects.get(projectName)!
    );
    if (result.kind === 'converted') {
      Object.assign(devDependencies, result.devDependencies);
      convertedCount++;
    } else {
      skipped.push(`- ${projectName}: ${result.reason}`);
    }
  }

  if (convertedCount === 0) {
    throw new Error(
      `No Storybook project was converted to @storybook/addon-vitest.\n${skipped.join('\n')}`
    );
  }
  if (skipped.length) {
    logger.warn(
      `These Storybook projects were not converted:\n${skipped.join('\n')}`
    );
  }

  const installTask = addDependenciesToPackageJson(
    tree,
    {},
    devDependencies,
    undefined,
    true
  );

  if (!options.skipFormat) {
    await formatFiles(tree);
  }

  // Other projects or scripts may still run the test runner, so removing it is
  // left to the user. Storybook 11 refuses to upgrade while it is declared.
  const nextSteps: string[] = [];
  const testRunnerManifests = findTestRunnerManifests(tree, storybookProjects);
  if (testRunnerManifests.length) {
    nextSteps.push(
      `Remove ${testRunnerPackage} from ${testRunnerManifests.join(', ')} once nothing runs it. Storybook 11 doesn't upgrade while it is declared.`
    );
  }
  const testRunnerReferences = findTestRunnerReferences(
    tree,
    storybookProjects,
    testRunnerManifests
  );
  if (testRunnerReferences.length) {
    nextSteps.push(
      `These still mention "test-storybook": ${testRunnerReferences.join(', ')}. Update the ones that run the test runner before you remove it. Check CI configuration and scripts outside package.json too.`
    );
  }
  const pmc = getPackageManagerCommand(detectPackageManager(tree.root));
  nextSteps.push(
    `Run "${pmc.exec} playwright install chromium" to download the browser the Storybook interaction tests run in.`
  );

  return runTasksInSerial(installTask, () => logger.info(nextSteps.join('\n')));
}

export default convertToVitestAddonGenerator;
