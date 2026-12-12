import {
  formatFiles,
  readNxJson,
  updateNxJson,
  type Tree,
} from '@nx/devkit/generators';

// The plugin only checks whether `compiler` is `vue-tsc`, so `tsc` keeps the
// targets `tsgo` produced. Removing the option would restore Vue projects' `vue-tsc`.
export default async function replaceTsgoCompiler(tree: Tree) {
  const nxJson = readNxJson(tree);
  let changed = false;
  for (const plugin of nxJson?.plugins ?? []) {
    if (typeof plugin === 'string' || plugin.plugin !== '@nx/vite/plugin') {
      continue;
    }
    const options = plugin.options as { compiler?: string } | undefined;
    if (options?.compiler === 'tsgo') {
      options.compiler = 'tsc';
      changed = true;
    }
  }
  if (!nxJson || !changed) {
    return { skipAgentic: true };
  }
  updateNxJson(tree, nxJson);
  await formatFiles(tree);
  return { skipAgentic: true };
}
