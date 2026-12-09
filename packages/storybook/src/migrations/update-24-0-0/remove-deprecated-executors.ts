import type { Tree } from '@nx/devkit/generators';
import { migrateRemovedExecutors } from '@nx/devkit/internals/generators';

export default function update(tree: Tree) {
  return migrateRemovedExecutors(
    tree,
    [
      '@nx/storybook:storybook',
      '@nx/storybook:build',
      '@nrwl/storybook:storybook',
      '@nrwl/storybook:build',
    ],
    async (tree, options) => {
      const { convertToInferred } =
        require('../../generators/convert-to-inferred/convert-to-inferred') as typeof import('../../generators/convert-to-inferred/convert-to-inferred');
      return convertToInferred(tree, options);
    }
  );
}
