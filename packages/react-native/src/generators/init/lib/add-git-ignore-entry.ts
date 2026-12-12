import { logger } from '@nx/devkit/utils';
import { Tree } from '@nx/devkit/generators';
import ignore from 'ignore';
import { gitIgnoreEntriesForReactNative } from './gitignore-entries';

export function addGitIgnoreEntry(host: Tree) {
  const gitignore = host.read('.gitignore', 'utf-8');
  if (gitignore === null) {
    logger.warn(`Couldn't find .gitignore file to update`);
    return;
  }

  let content = gitignore.trimEnd();

  const ig = ignore();
  ig.add(gitignore);

  if (!ig.ignores('apps/example/ios/Pods/Folly')) {
    content = `${content}\n${gitIgnoreEntriesForReactNative}\n`;
  }

  // also ignore nested node_modules folders due to symlink for React Native
  if (!ig.ignores('apps/example/node_modules')) {
    content = `${content}\n## Nested node_modules\n\nnode_modules/\n`;
  }

  host.write('.gitignore', content);
}
