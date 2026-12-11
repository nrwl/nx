import { output } from '@nx/devkit/utils';
import { type Tree } from '@nx/devkit/generators';
import { migrateToStorybook11 } from '../../generators/migrate-11/migrate-11';

// Storybook picks automigrations by comparing the installed version with its
// own, so no `packageJsonUpdates` group may install Storybook 11 before this.
export default async function migrateToStorybook11Migration(tree: Tree) {
  output.log({
    title: 'Migrating Storybook to v11',
    bodyLines: [
      `Nx calls the @nx/storybook:migrate-11 generator, which runs Storybook's upgrade command and its automigrations.`,
      `Read more at https://nx.dev/docs/technologies/test-tools/storybook/generators#migrate-11`,
    ],
  });
  const nextSteps = await migrateToStorybook11(tree, {
    autoAcceptAllPrompts: true,
  });
  return nextSteps.length ? { nextSteps, agentContext: nextSteps } : {};
}
