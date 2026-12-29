import { join } from 'node:path';
import { readJsonFile } from '../utils/fileutils';
import {
  MANIFEST_FIELD,
  manifestPathOf,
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
 * Checks that the manifest `<root>/package.json` points to declares exactly
 * `entryPoints`, keyed by subpath, and that each entry matches what its module
 * exports.
 */
export function assertValidPluginManifest(
  root: string,
  entryPoints: Record<string, () => Promise<unknown>>
) {
  const packageJson = readJsonFile(join(root, 'package.json'));
  const packageName = packageJson.name as string;
  const manifestPath = manifestPathOf(root, packageJson);
  if (!manifestPath) {
    throw new Error(
      `${packageName}'s package.json does not point to a manifest with "${MANIFEST_FIELD}"`
    );
  }
  const declared =
    readJsonFile<{ plugins?: Record<string, NxPluginManifestEntry> }>(
      manifestPath
    ).plugins ?? {};

  it(`should declare every plugin entry point in its manifest`, () => {
    expect(Object.keys(declared).sort()).toEqual(
      Object.keys(entryPoints).sort()
    );
  });

  for (const [subpath, load] of Object.entries(entryPoints)) {
    it(`should declare what ${subpath} exports`, async () => {
      const plugin = (await load()) as PluginModule;
      const createNodes = plugin.createNodes ?? plugin.createNodesV2;
      const hooks = HOOKS.filter((hook) => plugin[hook]);
      const entry = declared[subpath];

      // Nx names a plugin without a `name` export after its nx.json specifier.
      expect(entry.name).toBe(
        plugin.name ?? `${packageName}${subpath.slice(1)}`
      );
      expect(Object.keys(entry.hooks ?? {}).sort()).toEqual(
        [...(createNodes ? ['createNodes'] : []), ...hooks].sort()
      );
      expect(entry.hooks?.createNodes?.pattern).toBe(createNodes?.[0]);

      // A hook with an earlier one to take state from must say whether it does.
      const { createDependencies, createMetadata } = entry.hooks ?? {};
      if (createDependencies && createNodes) {
        expect(typeof createDependencies.standalone).toBe('boolean');
      }
      if (createMetadata && (createNodes || createDependencies)) {
        expect(typeof createMetadata.standalone).toBe('boolean');
      }
    });
  }
}
