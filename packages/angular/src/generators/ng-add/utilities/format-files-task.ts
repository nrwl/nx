import type { Tree } from '@nx/devkit/generators';
import { runNxSync } from '@nx/devkit/internals/executors';

export function formatFilesTask(tree: Tree): void {
  if (
    !tree
      .listChanges()
      .some((change) => change.type === 'CREATE' || change.type === 'UPDATE')
  ) {
    return;
  }

  try {
    runNxSync(`format`, { cwd: tree.root, stdio: [0, 1, 2] });
  } catch {}
}
