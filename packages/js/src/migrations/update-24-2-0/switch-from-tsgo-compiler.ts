import { readNxJson, type Tree } from '@nx/devkit';

const GUIDE_URL =
  'https://nx.dev/docs/kb/typescript-7#switch-from-the-tsgo-compiler';

export default async function switchFromTsgoCompiler(tree: Tree) {
  const tsgoEntries = (readNxJson(tree)?.plugins ?? []).flatMap(
    (plugin, index) =>
      typeof plugin !== 'string' &&
      plugin.plugin === '@nx/js/typescript' &&
      (plugin.options as { compiler?: string } | undefined)?.compiler === 'tsgo'
        ? [index]
        : []
  );
  if (!tsgoEntries.length) {
    return { skipAgentic: true };
  }

  return {
    nextSteps: [
      `The \`compiler: 'tsgo'\` option of @nx/js/typescript in nx.json is deprecated and will be removed in Nx 25. It runs \`tsgo\` from @typescript/native-preview, the preview build of the TypeScript 7 compiler, whose last build was published in July 2026. TypeScript 7 ships that compiler as \`tsc\`. Switch to it when the tasks of every project run \`tsc\` from TypeScript 7: ${GUIDE_URL}`,
    ],
    agentContext: [
      `nx.json sets \`compiler: 'tsgo'\` on the @nx/js/typescript registrations at these indexes of \`plugins\`: ${tsgoEntries.join(', ')}.`,
    ],
  };
}
