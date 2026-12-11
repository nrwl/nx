import type { Tree } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './ignore-storybook-logs';

describe('ignore-storybook-logs migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should add *storybook.log to .gitignore', async () => {
    tree.write('.gitignore', 'node_modules\nstorybook-static\n');

    const result = await migration(tree);

    expect(tree.read('.gitignore', 'utf-8')).toBe(
      'node_modules\nstorybook-static\n\n*storybook.log'
    );
    expect(result).toEqual({ skipAgentic: true });
  });

  it.each(['*storybook.log', '*.log'])(
    'should not change .gitignore when %s already ignores Storybook logs',
    async (entry) => {
      const gitignore = `node_modules\n${entry}\n`;
      tree.write('.gitignore', gitignore);

      await migration(tree);

      expect(tree.read('.gitignore', 'utf-8')).toBe(gitignore);
    }
  );

  it('should not create .gitignore', async () => {
    tree.delete('.gitignore');

    await migration(tree);

    expect(tree.exists('.gitignore')).toBe(false);
  });
});
