import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TempFs } from '../../internal-testing-utils/temp-fs';
import { readGeneratorsJson, runGeneratorCallback } from './generator-utils';

describe('readGeneratorsJson', () => {
  let tempFs: TempFs;
  let collection: string;
  let parentCollection: string;

  beforeEach(async () => {
    tempFs = new TempFs('generator-utils');
    collection = join(tempFs.tempDir, 'generators.json');
    parentCollection = join(tempFs.tempDir, 'parent.json');
    const generator = { factory: './generator', schema: './schema.json' };
    await tempFs.createFiles({
      'generators.json': JSON.stringify({
        extends: [parentCollection],
        generators: {
          library: generator,
          libraryx: { ...generator, hidden: true },
          component: { ...generator, aliases: ['c'] },
          hook: { ...generator, aliases: ['c'] },
          internal: { ...generator, hidden: true, aliases: ['move'] },
        },
      }),
      'parent.json': JSON.stringify({
        generators: { 'fix-configuration': generator, move: generator },
      }),
      'string-extends.json': JSON.stringify({ extends: parentCollection }),
    });
  });

  afterEach(() => tempFs.cleanup());

  it.each([
    ['a list', 'generators.json'],
    ['a string', 'string-extends.json'],
  ])(
    'should resolve generators from collections it extends as %s',
    (_, file) => {
      expect(
        readGeneratorsJson(
          join(tempFs.tempDir, file),
          'fix-configuration',
          null,
          {}
        )
      ).toMatchObject({
        generatorsFilePath: parentCollection,
        normalizedGeneratorName: 'fix-configuration',
        resolvedCollectionName: parentCollection,
      });
    }
  );

  it.each([
    ['libary', ['library']],
    ['fix-confiugration', ['fix-configuration']],
    ['v', ['c']],
    // The hidden `internal` claims `move` before the parent's `move`.
    ['mvoe', []],
  ])('should suggest the visible generators close to %s', (input, expected) => {
    expect(() => readGeneratorsJson(collection, input, null, {})).toThrow(
      new Error(
        [
          `Cannot find generator '${input}' in ${collection}.`,
          ...(expected.length
            ? [
                '',
                'Did you mean one of these?',
                ...expected.map((s) => `  - ${collection}:${s}`),
              ]
            : []),
        ].join('\n')
      )
    );
  });
});

describe('runGeneratorCallback', () => {
  it('should run a returned callback', async () => {
    const callback = vi.fn();
    await runGeneratorCallback(callback);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('should run the callback of a sync generator result', async () => {
    const callback = vi.fn();
    await runGeneratorCallback({ callback, outOfSyncMessage: 'out of sync' });
    expect(callback).toHaveBeenCalledOnce();
  });

  it('should accept a sync generator result without a callback', async () => {
    await expect(
      runGeneratorCallback({ outOfSyncMessage: 'out of sync' })
    ).resolves.toBeUndefined();
  });

  it('should accept no result', async () => {
    await expect(runGeneratorCallback(undefined)).resolves.toBeUndefined();
  });
});
