import {
  formatFiles,
  readNxJson,
  type Tree,
  updateNxJson,
} from '@nx/devkit/generators';

export default async function update(tree: Tree) {
  const nxJson = readNxJson(tree);
  const changedEntries: string[] = [];
  const plugins = nxJson?.plugins?.map((entry, index) => {
    const registration = typeof entry === 'string' ? { plugin: entry } : entry;
    const options = (registration.options ?? {}) as Record<string, unknown>;
    if (
      registration.plugin !== '@nx/cypress/plugin' ||
      options.installBinary !== undefined
    ) {
      return entry;
    }
    changedEntries.push(`plugins[${index}]`);
    return { ...registration, options: { ...options, installBinary: false } };
  });

  if (!changedEntries.length) {
    return { skipAgentic: true };
  }

  updateNxJson(tree, { ...nxJson, plugins });
  await formatFiles(tree);

  return {
    agentContext: [
      `Set "installBinary": false in these @nx/cypress/plugin entries of nx.json: ${changedEntries.join(', ')}.`,
    ],
    nextSteps: [
      'The migration set "installBinary": false in the @nx/cypress/plugin options in nx.json, so Nx does not install the Cypress binary. To let Nx install it before the tests, remove that option. Read https://nx.dev/docs/technologies/test-tools/cypress/introduction#installing-the-cypress-binary first.',
    ],
  };
}
