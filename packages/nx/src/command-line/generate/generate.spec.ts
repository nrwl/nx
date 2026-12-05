import { symlinkSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TempFs } from '../../internal-testing-utils/temp-fs';
import { output } from '../../utils/output';
import { generate } from './generate';

vi.mock('../../project-graph/utils/retrieve-workspace-files', () => ({
  retrieveProjectConfigurationsWithoutPluginInference: async () => ({
    'tools/my-plugin': { name: 'my-plugin', root: 'tools/my-plugin' },
  }),
}));

describe('generate', () => {
  let tempFs: TempFs;

  beforeEach(async () => {
    vi.stubEnv('NX_DAEMON', 'false');
    vi.spyOn(output, 'error').mockImplementation(() => {});
    tempFs = new TempFs('generate');
    const generator = { factory: './generator', schema: './schema.json' };
    const collection = (
      dir: string,
      name: string,
      generatorsJson: Record<string, unknown>
    ) => ({
      [`${dir}/package.json`]: JSON.stringify({
        name,
        generators: './generators.json',
      }),
      [`${dir}/generators.json`]: JSON.stringify(generatorsJson),
    });
    await tempFs.createFiles({
      'nx.json': '{}',
      'package.json': JSON.stringify({
        name: 'ws',
        devDependencies: { '@acme/a': '*', '@acme/b': '*', '@acme/c': '*' },
      }),
      ...collection('tools/my-plugin', 'my-plugin', {
        generators: { library: generator },
      }),
      ...collection('node_modules/@acme/a', '@acme/a', {
        extends: ['@acme/base'],
        generators: { library: generator },
      }),
      ...collection('node_modules/@acme/b', '@acme/b', {
        extends: ['@acme/base'],
        generators: { library: generator },
      }),
      ...collection('node_modules/@acme/c', '@acme/c', {
        extends: ['@acme/tools'],
        generators: {
          library: generator,
          workshops: generator,
          workshopx: { ...generator, hidden: true },
        },
      }),
      'node_modules/@acme/c/schema.json': '{}',
      ...collection('node_modules/@acme/tools', '@acme/tools', {
        generators: { workshop: generator },
      }),
      ...collection('node_modules/@acme/base', '@acme/base', {
        generators: { move: generator },
      }),
    });
    symlinkSync(
      join(tempFs.tempDir, 'tools/my-plugin'),
      join(tempFs.tempDir, 'node_modules/my-plugin')
    );
  });

  afterEach(() => {
    tempFs.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [
      'libary',
      ['  - my-plugin:library', '  - @acme/a:library', '  - @acme/b:library'],
    ],
    ['mvoe', ['  - @acme/base:move']],
    ['workshopx', ['  - @acme/tools:workshop', '  - @acme/c:workshops']],
  ])(
    'should suggest close generators for the unknown name %s',
    async (generatorName, suggestions) => {
      expect(
        await generate({
          generator: generatorName,
          interactive: false,
          skipProjectGraph: true,
          help: true,
        })
      ).toBe(1);
      expect(output.error).toHaveBeenCalledWith({
        title: `Could not find any generators named "${generatorName}"`,
        bodyLines: [
          'Did you mean one of these?',
          ...suggestions,
          'Pass --verbose to see the stacktrace.',
        ],
      });
    }
  );
});
