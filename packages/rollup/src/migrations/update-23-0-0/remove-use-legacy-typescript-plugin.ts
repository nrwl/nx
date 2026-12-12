import {
  formatFiles,
  getProjects,
  readNxJson,
  readProjectConfiguration,
  removeDependenciesFromPackageJson,
  Tree,
  updateNxJson,
  updateProjectConfiguration,
  visitNotIgnoredFiles,
} from '@nx/devkit/generators';
import { tsquery } from '@nx/devkit/internals/utils';
import type {
  PropertyAssignment,
  ShorthandPropertyAssignment,
} from 'typescript';

const ROLLUP_CONFIG_NAMES = [
  'rollup.config.cjs',
  'rollup.config.mjs',
  'rollup.config.js',
  'rollup.config.ts',
];

const PROPERTY_NAME = 'useLegacyTypescriptPlugin';

export default async function (tree: Tree) {
  const projects = getProjects(tree);

  // Track whether the migration actually stripped any legacy config so we
  // only strip the orphan devDep when it was needed (a user could have
  // installed `rollup-plugin-typescript2` for their own custom rollup setup).
  let anyChange = false;

  for (const [projectName] of projects) {
    const projectConfig = readProjectConfiguration(tree, projectName);

    let projectJsonChanged = false;

    if (projectConfig.targets) {
      for (const [, targetConfig] of Object.entries(projectConfig.targets)) {
        if (
          targetConfig.executor !== '@nx/rollup:rollup' &&
          targetConfig.executor !== '@nrwl/rollup:rollup'
        ) {
          continue;
        }

        if (
          targetConfig.options &&
          'useLegacyTypescriptPlugin' in targetConfig.options
        ) {
          delete targetConfig.options.useLegacyTypescriptPlugin;
          projectJsonChanged = true;
        }

        if (targetConfig.configurations) {
          for (const [, config] of Object.entries(
            targetConfig.configurations
          )) {
            if ('useLegacyTypescriptPlugin' in config) {
              delete config.useLegacyTypescriptPlugin;
              projectJsonChanged = true;
            }
          }
        }
      }
    }

    if (projectJsonChanged) {
      updateProjectConfiguration(tree, projectName, projectConfig);
      anyChange = true;
    }

    visitNotIgnoredFiles(tree, projectConfig.root, (filePath) => {
      const basename = filePath.split('/').pop();
      if (!basename || !ROLLUP_CONFIG_NAMES.includes(basename)) return;
      if (stripFromRollupConfig(tree, filePath)) {
        anyChange = true;
      }
    });
  }

  // Strip from nx.json targetDefaults (keyed by target name or executor name).
  const nxJson = readNxJson(tree);
  if (nxJson?.targetDefaults) {
    const ROLLUP_EXECUTORS = ['@nx/rollup:rollup', '@nrwl/rollup:rollup'];
    let nxJsonChanged = false;

    for (const [targetOrExecutor, targetDefault] of Object.entries(
      nxJson.targetDefaults
    )) {
      // This migration predates the filtered array value form, so values are
      // always plain objects here; skip arrays defensively to stay type-safe.
      if (Array.isArray(targetDefault)) {
        continue;
      }
      if (
        !ROLLUP_EXECUTORS.includes(targetOrExecutor) &&
        !ROLLUP_EXECUTORS.includes((targetDefault as any).executor)
      ) {
        continue;
      }

      if (
        targetDefault.options &&
        'useLegacyTypescriptPlugin' in targetDefault.options
      ) {
        delete targetDefault.options.useLegacyTypescriptPlugin;
        nxJsonChanged = true;
      }

      if (targetDefault.configurations) {
        for (const [, config] of Object.entries(targetDefault.configurations)) {
          if ('useLegacyTypescriptPlugin' in config) {
            delete (config as any).useLegacyTypescriptPlugin;
            nxJsonChanged = true;
          }
        }
      }
    }

    if (nxJsonChanged) {
      updateNxJson(tree, nxJson);
      anyChange = true;
    }
  }

  // Only strip the orphan devDep when we actually stripped a legacy config.
  // Skipping otherwise preserves a user's own dep on rollup-plugin-typescript2.
  if (anyChange) {
    removeDependenciesFromPackageJson(tree, [], ['rollup-plugin-typescript2']);
  }

  await formatFiles(tree);
}

function stripFromRollupConfig(tree: Tree, filePath: string): boolean {
  const original = tree.read(filePath, 'utf-8');
  if (!original?.includes(PROPERTY_NAME)) return false;

  // Filter by the property NAME (not any descendant Identifier) so we don't
  // strip `{ alias: useLegacyTypescriptPlugin }` where the identifier appears as a value.
  // Also handle shorthand `{ useLegacyTypescriptPlugin }` — strip the entry, leave
  // the variable declaration behind (not our problem).
  const matches = (
    tsquery.query(
      tsquery.ast(original),
      'PropertyAssignment, ShorthandPropertyAssignment'
    ) as (PropertyAssignment | ShorthandPropertyAssignment)[]
  ).filter((p) => p.name && (p.name as any).text === PROPERTY_NAME);
  if (matches.length === 0) return false;

  // Walk in reverse so each splice doesn't shift the offsets of remaining matches
  // (a file may legitimately contain multiple withNx({...}) calls, e.g. multi-format
  // configs returning more than one rollup options object).
  let updated = original;
  for (const propNode of matches.slice().reverse()) {
    let start = propNode.getStart();
    let end = propNode.getEnd();
    if (updated[end] === ',') end += 1;

    // If the property occupies its own line, drop the whole line including indentation.
    const lineStart = updated.lastIndexOf('\n', start - 1) + 1;
    const nextNewline = updated.indexOf('\n', end);
    const lineEnd = nextNewline === -1 ? updated.length : nextNewline + 1;
    if (
      /^\s*$/.test(updated.slice(lineStart, start)) &&
      /^\s*$/.test(updated.slice(end, lineEnd))
    ) {
      start = lineStart;
      end = lineEnd;
    }

    updated = updated.slice(0, start) + updated.slice(end);
  }

  tree.write(filePath, updated);
  return true;
}
