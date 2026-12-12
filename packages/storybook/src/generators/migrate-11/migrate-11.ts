import {
  formatFiles,
  readJson,
  type Tree,
  visitNotIgnoredFiles,
} from '@nx/devkit/generators';
import { getPackageManagerCommand } from '@nx/devkit/workspace';
import { logger, output } from '@nx/devkit/utils';
import { assertSupportedStorybookVersion } from '../../utils/assert-supported-storybook-version';
import { isDryRun, storybookMajorVersion } from '../../utils/utilities';
import {
  callUpgrade,
  checkStorybookInstalled,
} from '../migrate-10/calling-storybook-cli';
import {
  disableUninstalledAddonsRule,
  findStorybookEslintConfigs,
} from './lib/disable-uninstalled-addons-rule';
import { removePreviewUrl } from './lib/remove-preview-url';
import {
  findInstalledTestRunner,
  replaceTestRunner,
} from './lib/replace-test-runner';
import {
  findTestRunnerManifests,
  getStorybookProjectManifests,
  getStorybookProjects,
  testRunnerPackage,
} from '../convert-to-vitest-addon/lib/convert-project';
import type { Schema } from './schema';

export async function migrate11Generator(tree: Tree, schema: Schema) {
  const nextSteps = await migrateToStorybook11(tree, schema);
  if (nextSteps.length) {
    logger.warn(nextSteps.join('\n'));
  }
}

/**
 * Replaces the test runner Storybook 11 removed, runs Storybook's upgrade
 * command, then fixes what Storybook 11 breaks in Nx workspaces. Returns the
 * steps left for the user.
 */
export async function migrateToStorybook11(
  tree: Tree,
  schema: Schema
): Promise<string[]> {
  assertSupportedStorybookVersion(tree);

  if (!checkStorybookInstalled(readJson(tree, 'package.json'))) {
    output.error({
      title: 'No Storybook packages installed',
      bodyLines: [
        `🚨 Nx did not find any Storybook packages installed in your workspace.`,
        `So no migration is necessary.`,
      ],
    });
    return [];
  }

  // Storybook's upgrade moves one major version at a time.
  const storybookMajor = storybookMajorVersion(tree);
  if (storybookMajor !== undefined && storybookMajor < 10) {
    const generators: string[] = [];
    for (let major = storybookMajor + 1; major <= 10; major++) {
      generators.push(`"nx g @nx/storybook:migrate-${major}"`);
    }
    return [
      `Storybook 11's upgrade needs Storybook 10, and the workspace has Storybook ${storybookMajor}. Run ${generators.join(', then ')}, then run "nx g @nx/storybook:migrate-11" again.`,
    ];
  }

  if (!hasStorybookConfigDirectory(tree)) {
    output.warn({
      title: 'No Storybook projects found',
      bodyLines: [
        'Nx did not find a ".storybook" directory, so there is no Storybook project to upgrade.',
      ],
    });
    return [];
  }

  const storybookProjects = await getStorybookProjects(tree);
  const testRunnerManifests = findTestRunnerManifests(tree, storybookProjects);
  if (isDryRun()) {
    return [
      `This is a dry run, so Nx did not ${testRunnerManifests.length ? `replace ${testRunnerPackage} with @storybook/addon-vitest, ` : ''}run "${getPackageManagerCommand().dlx} storybook@11 upgrade" or the fixes that depend on its result.`,
    ];
  }

  // Storybook's upgrade refuses to run while the test runner is installed.
  const replacement = testRunnerManifests.length
    ? await replaceTestRunner(tree.root, testRunnerManifests)
    : { upgradable: true, nextSteps: [] };
  if (!replacement.upgradable) {
    return replacement.nextSteps;
  }
  const installedTestRunner = findInstalledTestRunner(
    tree.root,
    storybookProjects
  );
  if (installedTestRunner) {
    return [
      `Storybook stays on version 10, because ${testRunnerPackage} is still installed in "${installedTestRunner}" and Storybook 11's upgrade refuses to run while it is. Remove the package that installs it, or reinstall your dependencies if none does, then run "nx g @nx/storybook:migrate-11" again.`,
      ...replacement.nextSteps,
    ];
  }

  const nextSteps: string[] = [];

  // The upgrade's eslintPlugin automigration adds eslint-plugin-storybook.
  const eslintConfigsBefore = await findStorybookEslintConfigs(tree);
  const { success } = callUpgrade(schema, 11);
  // The upgrade writes to disk, so the tree reads the version it left behind.
  // Blockers stop it before any change; failed automigrations stop it after.
  const upgraded = (storybookMajorVersion(tree) ?? 0) >= 11;
  if (!success) {
    nextSteps.push(
      upgraded
        ? 'The Storybook 11 upgrade finished with errors. Review its output and fix what it reports.'
        : 'Storybook did not upgrade to version 11. Fix the problems it reported, then run "nx g @nx/storybook:migrate-11".'
    );
  }

  if (upgraded) {
    const previewUrlReferences = await removePreviewUrl(
      tree,
      getStorybookProjectManifests(storybookProjects)
    );
    if (previewUrlReferences.length) {
      nextSteps.push(
        `Storybook 11 fails on the --preview-url flag and the "previewUrl" option, which Nx did not remove from ${previewUrlReferences.join(', ')}. Remove them from the ones that run Storybook. Check CI configuration and scripts outside package.json too.`
      );
    }
    const eslintConfigsNotUpdated = await disableUninstalledAddonsRule(
      tree,
      eslintConfigsBefore
    );
    if (eslintConfigsNotUpdated.length) {
      nextSteps.push(
        `Storybook added eslint-plugin-storybook to ${eslintConfigsNotUpdated.join(', ')}. Its "storybook/no-uninstalled-addons" rule fails in projects without their own package.json. Turn it off for ".storybook/main.*" files in those configs.`
      );
    }
    await formatFiles(tree);
  }

  return [...nextSteps, ...replacement.nextSteps];
}

// Storybook's upgrade looks for these directories and fails when it finds none.
const storybookConfigDirectories = new Set(['.storybook', '.rnstorybook']);

function hasStorybookConfigDirectory(tree: Tree): boolean {
  let found = false;
  visitNotIgnoredFiles(tree, '', (path) => {
    found ||= path
      .split('/')
      .slice(0, -1)
      .some((segment) => storybookConfigDirectories.has(segment));
  });
  return found;
}

export default migrate11Generator;
