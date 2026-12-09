import { Tree } from '@nx/devkit/generators';
import ignore from 'ignore';

// Storybook commands write their logs, such as `debug-storybook.log` when they
// fail, to the directory they run from.
const storybookLogsEntry = '*storybook.log';

export function updateGitignore(tree: Tree) {
  if (!tree.exists('.gitignore')) {
    return;
  }
  const gitignore = tree.read('.gitignore', 'utf-8');

  const regex = /storybook-static/gm;
  const hasStorybookStatic = regex.test(gitignore ?? '');
  if (!hasStorybookStatic) {
    tree.write('.gitignore', `${gitignore}\n\nstorybook-static`);
  }
  addStorybookLogsToGitignore(tree);
}

export function addStorybookLogsToGitignore(tree: Tree): void {
  const gitignore = tree.read('.gitignore', 'utf-8');
  if (
    gitignore === null ||
    ignore().add(gitignore).ignores(storybookLogsEntry)
  ) {
    return;
  }
  tree.write('.gitignore', `${gitignore}\n${storybookLogsEntry}`);
}
