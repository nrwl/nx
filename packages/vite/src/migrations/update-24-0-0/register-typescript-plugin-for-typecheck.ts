import { formatFiles, type Tree } from '@nx/devkit/generators';
import { registerTypescriptPluginForTypecheck } from '@nx/js/internal';

export default async function update(tree: Tree) {
  if (!registerTypescriptPluginForTypecheck(tree, '@nx/vite/plugin')) {
    return { skipAgentic: true };
  }
  await formatFiles(tree);
}
