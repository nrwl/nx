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
      registration.plugin !== '@nx/playwright/plugin' ||
      options.installBrowsers !== undefined
    ) {
      return entry;
    }
    changedEntries.push(`plugins[${index}]`);
    return { ...registration, options: { ...options, installBrowsers: false } };
  });

  if (!changedEntries.length) {
    return { skipAgentic: true };
  }

  updateNxJson(tree, { ...nxJson, plugins });
  await formatFiles(tree);

  return {
    agentContext: [
      `Set "installBrowsers": false in these @nx/playwright/plugin entries of nx.json: ${changedEntries.join(', ')}.`,
    ],
    nextSteps: [
      'The migration set "installBrowsers": false in the @nx/playwright/plugin options in nx.json, so Nx does not install the Playwright browsers. To let Nx install them before the tests, remove that option. Read https://nx.dev/docs/technologies/test-tools/playwright/introduction#installing-browsers first.',
    ],
  };
}
