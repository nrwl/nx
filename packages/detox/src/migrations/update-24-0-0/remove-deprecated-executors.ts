import type { Tree } from '@nx/devkit/generators';
import { migrateRemovedExecutors } from '@nx/devkit/internals/generators';

export default function update(tree: Tree) {
  return migrateRemovedExecutors(
    tree,
    [
      '@nx/detox:build',
      '@nx/detox:test',
      '@nrwl/detox:build',
      '@nrwl/detox:test',
    ],
    async (tree, options) => {
      const { convertToInferred } =
        require('../../generators/convert-to-inferred/convert-to-inferred') as typeof import('../../generators/convert-to-inferred/convert-to-inferred');
      // The callback only prints the options the converter could not carry
      // over; migrateRemovedExecutors discards it.
      const flushLogs = await convertToInferred(tree, options);
      flushLogs();
    }
  );
}
