import { join } from 'node:path';
import { readJsonFile } from '../utils/fileutils';
import {
  MANIFEST_FILE,
  type NxPluginManifestEntry,
} from '../project-graph/plugins/isolation/plugin-manifest';

const HOOKS = [
  'createDependencies',
  'createMetadata',
  'preTasksExecution',
  'postTasksExecution',
] as const;

type PluginModule = {
  name?: string;
  createNodes?: readonly [string, unknown];
  createNodesV2?: readonly [string, unknown];
} & Partial<Record<(typeof HOOKS)[number], unknown>>;

/**
 * Checks that `<root>/nx-plugin.json` declares exactly `entryPoints`, keyed by
 * subpath, and that each entry matches what its module exports.
 */
export function assertValidPluginManifest(
  root: string,
  entryPoints: Record<string, () => Promise<unknown>>
) {
  const packageName = readJsonFile<{ name: string }>(
    join(root, 'package.json')
  ).name;
  const declared =
    readJsonFile<{ plugins?: Record<string, NxPluginManifestEntry> }>(
      join(root, MANIFEST_FILE)
    ).plugins ?? {};

  it(`should declare every plugin entry point in ${MANIFEST_FILE}`, () => {
    expect(Object.keys(declared).sort()).toEqual(
      Object.keys(entryPoints).sort()
    );
  });

  for (const [subpath, load] of Object.entries(entryPoints)) {
    it(`should declare what ${subpath} exports`, async () => {
      const plugin = (await load()) as PluginModule;
      const createNodes = plugin.createNodes ?? plugin.createNodesV2;
      const hooks = HOOKS.filter((hook) => plugin[hook]);
      const { dependenciesFromCreateNodes, ...entry } = declared[subpath];

      // Nx names a plugin without a `name` export after its nx.json specifier.
      expect(entry).toStrictEqual({
        name: plugin.name ?? `${packageName}${subpath.slice(1)}`,
        ...(createNodes && { createNodes: createNodes[0] }),
        ...(hooks.length && { hooks }),
      });

      // Only a plugin with both hooks can share state between them.
      expect(typeof dependenciesFromCreateNodes).toBe(
        createNodes && plugin.createDependencies ? 'boolean' : 'undefined'
      );
    });
  }
}
