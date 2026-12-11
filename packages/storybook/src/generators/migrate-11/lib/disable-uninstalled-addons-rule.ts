import { joinPathFragments } from '@nx/devkit/utils';
import { type Tree } from '@nx/devkit/generators';
import {
  addOverrideToLintConfig,
  findEslintFile,
  isEslintConfigSupported,
  isFlatConfig,
  useFlatConfig,
} from '@nx/eslint/internal';
import { basename } from 'node:path';
import {
  ancestorDirectories,
  getStorybookProjects,
} from '../../convert-to-vitest-addon/lib/convert-project';

const rule = 'storybook/no-uninstalled-addons';

/**
 * Maps each ESLint config that loads eslint-plugin-storybook to the directory
 * it sits in. Checks the workspace root, each Storybook project's root and
 * the directories between them.
 */
export async function findStorybookEslintConfigs(
  tree: Tree
): Promise<Map<string, string>> {
  const roots = new Set([
    '',
    ...[...(await getStorybookProjects(tree)).values()].flatMap((project) =>
      ancestorDirectories(project.root)
    ),
  ]);
  const configs = new Map<string, string>();
  for (const root of roots) {
    const file = findEslintFile(tree, root);
    if (!file) {
      continue;
    }
    const path = joinPathFragments(root, file);
    const content = tree.read(path, 'utf-8') ?? '';
    if (
      content.includes('eslint-plugin-storybook') ||
      content.includes('plugin:storybook/')
    ) {
      configs.set(path, root);
    }
  }
  return configs;
}

/**
 * Turns off `storybook/no-uninstalled-addons` in the ESLint configs that gained
 * eslint-plugin-storybook since `configsBefore` was read. The rule reads
 * `./package.json` from where ESLint runs and throws in projects without one.
 * Returns the configs it could not update.
 */
export async function disableUninstalledAddonsRule(
  tree: Tree,
  configsBefore: Map<string, string>
): Promise<string[]> {
  const notUpdated: string[] = [];
  for (const [path, root] of await findStorybookEslintConfigs(tree)) {
    if (configsBefore.has(path)) {
      continue;
    }
    const content = tree.read(path, 'utf-8');
    // A config that already names the rule keeps the user's choice.
    if (content?.includes(rule)) {
      continue;
    }
    // The helpers below write flat configs or `.eslintrc.json` only, in the
    // format the workspace root uses.
    const isFlat = isFlatConfig(path);
    if (
      !isEslintConfigSupported(tree, root) ||
      isFlat !== useFlatConfig(tree) ||
      (!isFlat && basename(path) !== '.eslintrc.json')
    ) {
      notUpdated.push(path);
      continue;
    }
    try {
      addOverrideToLintConfig(tree, root, {
        files: ['**/.storybook/main.@(js|cjs|mjs|ts)'],
        rules: { [rule]: 'off' },
      });
    } catch {
      notUpdated.push(path);
      continue;
    }
    // A flat config that doesn't export an array literal is left unchanged.
    if (tree.read(path, 'utf-8') === content) {
      notUpdated.push(path);
    }
  }
  return notUpdated;
}
