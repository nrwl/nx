import {
  formatFiles,
  parseJson,
  type Tree,
  visitNotIgnoredFiles,
  writeJson,
} from '@nx/devkit';
import { posix } from 'node:path';
import { intersects, lt, major, minVersion, validRange } from 'semver';

const firstPatchedVersionByMajor: Record<number, string> = {
  15: '15.5.31',
  16: '16.5.2',
};

export default async function update(tree: Tree) {
  const updated: string[] = [];
  const spanningMajors: string[] = [];
  const unparseable: string[] = [];

  visitNotIgnoredFiles(tree, '', (path) => {
    // `nx migrate` updates the root package.json through packageJsonUpdates.
    if (posix.basename(path) !== 'package.json' || path === 'package.json') {
      return;
    }
    const content = tree.read(path, 'utf-8');
    if (!content?.includes('"next"')) {
      return;
    }

    let json: Record<string, any>;
    try {
      json = parseJson(content);
    } catch {
      unparseable.push(path);
      return;
    }

    let changed = false;
    for (const section of ['dependencies', 'devDependencies']) {
      const range = json[section]?.next;
      const min =
        typeof range === 'string' && validRange(range)
          ? minVersion(range)
          : null;
      if (!min) {
        continue;
      }
      // A range that also allows a later major has no single patched target.
      if (intersects(range, `>=${major(min) + 1}.0.0`)) {
        const allowsUnpatched = Object.entries(firstPatchedVersionByMajor).some(
          ([nextMajor, firstPatched]) =>
            intersects(range, `>=${nextMajor}.0.0 <${firstPatched}`)
        );
        if (allowsUnpatched && !spanningMajors.includes(path)) {
          spanningMajors.push(path);
        }
        continue;
      }
      const firstPatched = firstPatchedVersionByMajor[major(min)];
      if (firstPatched && lt(min, firstPatched)) {
        json[section].next = `~${firstPatched}`;
        changed = true;
      }
    }
    if (changed) {
      writeJson(tree, path, json);
      updated.push(path);
    }
  });

  await formatFiles(tree);

  const messages: string[] = [];
  if (updated.length) {
    // `nx migrate` only installs when the root package.json or a catalog changes.
    messages.push(
      `Updated "next" in these package.json files. Run your package manager's install command so the lock file and node_modules pick up the patched release: ${updated.join(', ')}`
    );
  }
  if (spanningMajors.length) {
    messages.push(
      `These package.json files set "next" to a range that spans more than one major version and allows a release below 15.5.31 or 16.5.2, so they were left unchanged. Raise the lower bound to 15.5.31 or 16.5.2, whichever matches the major version the project uses, then run your package manager's install command: ${spanningMajors.join(', ')}`
    );
  }
  if (unparseable.length) {
    messages.push(
      `Could not parse these package.json files to check their "next" version. If one sets "next" to a 15.x range below 15.5.31 or a 16.x range below 16.5.2, set it to "~15.5.31" or "~16.5.2": ${unparseable.join(', ')}`
    );
  }
  if (messages.length) {
    return { nextSteps: messages, agentContext: messages };
  }
}
