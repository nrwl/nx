import type { Tree } from '@nx/devkit/generators';
import { addStorybookLogsToGitignore } from '../../generators/init/lib/update-gitignore';

export default async function update(tree: Tree) {
  addStorybookLogsToGitignore(tree);

  return { skipAgentic: true };
}
