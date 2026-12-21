import {
  formatFiles,
  parseJson,
  type Tree,
  visitNotIgnoredFiles,
  writeJson,
} from '@nx/devkit';
import { posix } from 'node:path';
import { lt, major, minVersion, validRange } from 'semver';

const patchedNext16Version = '~16.5.2';
const firstPatchedNext16Version = '16.5.2';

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
      if (min && major(min) === 16 && lt(min, firstPatchedNext16Version)) {
        json[section].next = patchedNext16Version;
        changed = true;
      }
    }
    if (changed) {
      writeJson(tree, path, json);
    }
  });

  await formatFiles(tree);

  if (unparseable.length) {
    const message = `Could not parse these package.json files to check their "next" version. If one sets "next" to a 16.x range below ${firstPatchedNext16Version}, set it to "${patchedNext16Version}": ${unparseable.join(', ')}`;
    return { nextSteps: [message], agentContext: [message] };
  }
}
