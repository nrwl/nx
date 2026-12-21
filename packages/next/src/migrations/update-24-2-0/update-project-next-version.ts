import {
  formatFiles,
  parseJson,
  type Tree,
  visitNotIgnoredFiles,
  writeJson,
} from '@nx/devkit';
import { posix } from 'node:path';
import { lt, major, minVersion, validRange } from 'semver';

const firstPatchedVersionByMajor: Record<number, string> = {
  15: '15.5.31',
  16: '16.5.2',
};

export default async function update(tree: Tree) {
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
      const firstPatched = min && firstPatchedVersionByMajor[major(min)];
      if (firstPatched && lt(min, firstPatched)) {
        json[section].next = `~${firstPatched}`;
        changed = true;
      }
    }
    if (changed) {
      writeJson(tree, path, json);
    }
  });

  await formatFiles(tree);

  if (unparseable.length) {
    const message = `Could not parse these package.json files to check their "next" version. If one sets "next" to a 15.x range below 15.5.31 or a 16.x range below 16.5.2, set it to "~15.5.31" or "~16.5.2": ${unparseable.join(', ')}`;
    return { nextSteps: [message], agentContext: [message] };
  }
}
