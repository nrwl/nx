import {
  addDependenciesToPackageJson,
  formatFiles,
} from '@nx/devkit/generators';
import {
  detectPackageManager,
  getPackageManagerCommand,
  type ProjectConfiguration,
} from '@nx/devkit/workspace';
import { joinPathFragments, logger } from '@nx/devkit/utils';
import { FsTree, flushChanges } from '@nx/devkit/internals/generators';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ancestorDirectories,
  convertProject,
  findTestRunnerReferences,
  getStorybookProjects,
  removeTestRunner,
  testRunnerPackage,
} from '../../convert-to-vitest-addon/lib/convert-project';

export interface TestRunnerReplacement {
  upgradable: boolean;
  nextSteps: string[];
}

const staysOnStorybook10 =
  'Storybook 11 removed the test runner, so Storybook stays on version 10.';
const rerunMigrate11 =
  'then run "nx g @nx/storybook:migrate-11" again. To keep the test runner, stay on Storybook 10.';

/**
 * Converts every Storybook project to `@storybook/addon-vitest`, or none when
 * one can't be converted, then removes the test runner and installs. Writes
 * through its own tree: Nx flushes the migration's tree after the upgrade has
 * written to disk, so changes recorded there would overwrite the upgrade's.
 */
export async function replaceTestRunner(
  root: string,
  manifests: string[]
): Promise<TestRunnerReplacement> {
  const tree = new FsTree(root, false);
  const storybookProjects = await getStorybookProjects(tree);
  if (!storybookProjects.size) {
    return {
      upgradable: false,
      nextSteps: [
        `${staysOnStorybook10} No project has a Storybook config in its ".storybook" directory, so Nx can't convert its interaction tests to @storybook/addon-vitest. Remove ${testRunnerPackage} from ${manifests.join(', ')}, ${rerunMigrate11}`,
      ],
    };
  }

  const devDependencies: Record<string, string> = {};
  const skipped: string[] = [];
  for (const [projectName, project] of storybookProjects) {
    const result = convertProject(tree, projectName, project);
    if (result.kind === 'converted') {
      Object.assign(devDependencies, result.devDependencies);
    } else {
      skipped.push(`- ${projectName}: ${result.reason}`);
    }
  }
  if (skipped.length) {
    return {
      upgradable: false,
      nextSteps: [
        `${staysOnStorybook10} Nx converts the interaction tests to @storybook/addon-vitest only when it can convert every Storybook project, and these can't be converted:\n${skipped.join('\n')}\nFix them, or remove ${testRunnerPackage} from ${manifests.join(', ')} if they don't use it, ${rerunMigrate11}`,
      ],
    };
  }

  removeTestRunner(tree, manifests);
  addDependenciesToPackageJson(tree, {}, devDependencies, undefined, true);
  await formatFiles(tree);
  const changes = tree.listChanges();
  flushChanges(root, changes);
  logger.info(
    `Replaced ${testRunnerPackage}, which Storybook 11 removed, with @storybook/addon-vitest. Updated ${changes.map((change) => change.path).join(', ')}.`
  );

  const nextSteps: string[] = [];
  const references = findTestRunnerReferences(
    tree,
    storybookProjects,
    manifests
  );
  if (references.length) {
    nextSteps.push(
      `These still mention "test-storybook": ${references.join(', ')}. The test runner is removed, so the ones that run it fail until you update them, for example to run the project's "test-storybook" target. Check CI configuration and scripts outside package.json too.`
    );
  }
  const pmc = getPackageManagerCommand(detectPackageManager(root));
  nextSteps.push(
    `Run "${pmc.exec} playwright install chromium" to download the browser the Storybook interaction tests run in.`
  );

  try {
    execSync(pmc.install, { cwd: root, stdio: [0, 1, 2], windowsHide: true });
  } catch {
    return {
      upgradable: false,
      nextSteps: [
        `"${pmc.install}" failed after Nx replaced ${testRunnerPackage} with @storybook/addon-vitest, so Storybook stays on version 10. Fix the install, then run "nx g @nx/storybook:migrate-11" again.`,
        ...nextSteps,
      ],
    };
  }

  return { upgradable: true, nextSteps };
}

/**
 * The first test runner in `node_modules` from a Storybook project up to the
 * workspace root. Storybook's upgrade refuses to run while one is installed.
 */
export function findInstalledTestRunner(
  root: string,
  storybookProjects: Map<string, ProjectConfiguration>
): string | undefined {
  for (const project of storybookProjects.values()) {
    for (const directory of ancestorDirectories(project.root)) {
      const installed = joinPathFragments(
        directory,
        'node_modules',
        testRunnerPackage
      );
      if (existsSync(join(root, installed, 'package.json'))) {
        return installed;
      }
    }
  }
  return undefined;
}
