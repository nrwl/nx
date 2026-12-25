import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { dataDir, home } = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const make = (prefix: string): string =>
    realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  delete process.env.CARGO_HOME;
  return { dataDir: make('evaluation-cache-data-'), home: make('home-') };
});
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => home,
}));
vi.mock('../../../utils/cache-directory', () => ({
  workspaceDataDirectory: dataDir,
  workspaceDataDirectoryForWorkspace: () => dataDir,
  cacheDirectoryForWorkspace: () => dataDir,
  LOCAL_DB_NAME: 'workspace',
  sharedDataDirectory: () => dataDir,
}));

import { CallTrace } from '../../../native';
import { removeDbConnections } from '../../../utils/db-connection';
import { CreateNodesCache, startStamp } from './evaluation-cache';

describe('a call that probed the home directory', () => {
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ws' };
  const missing = join(home, '.node_libraries', 'typescript');

  afterAll(() => {
    removeDbConnections();
    for (const dir of [dataDir, home]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Past the tick of every write made so far.
  const laterStamp = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return startStamp()!;
  };

  const store = (probe: string, startedNs: bigint) =>
    new CreateNodesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    ).store(
      ['a/config.js'],
      context,
      [],
      {
        trace: new CallTrace({
          reads: [],
          listings: [],
          probes: [probe],
          writes: [],
        }),
        env: { names: [], all: false },
      },
      startedNs,
      true
    );

  it('should be stored when another program wrote there meanwhile', async () => {
    const started = startStamp()!;
    writeFileSync(join(home, '.other-program.json'), '');

    expect(await store(missing, started)).toBe(true);
  });

  it('should not be stored when the path was added meanwhile', async () => {
    const started = startStamp()!;
    mkdirSync(join(home, '.node_libraries'));

    expect(await store(missing, started)).toBe(false);
  });

  it('should not be stored when the path was removed meanwhile', async () => {
    const rc = join(home, '.toolrc');
    writeFileSync(rc, '');
    const started = startStamp()!;
    rmSync(rc);

    expect(await store(rc, started)).toBe(false);
  });

  it('should not be stored when the path was replaced meanwhile', async () => {
    const tool = join(home, '.tool');
    mkdirSync(tool);
    const started = startStamp()!;
    rmSync(tool, { recursive: true });
    mkdirSync(tool);

    expect(await store(tool, started)).toBe(false);
  });

  it('should not be stored when it started before the first listing', async () => {
    writeFileSync(join(home, '.other-program.json'), 'again');
    writeFileSync(join(home, '.another.json'), '');

    expect(await store(join(home, '.absent'), 1n)).toBe(false);
  });

  describe('and the Cargo home in it', () => {
    const cargo = join(home, '.cargo');
    const config = join(cargo, 'config.toml');
    const writeToBoth = () => {
      writeFileSync(join(home, '.written'), '');
      writeFileSync(join(cargo, '.written'), '');
    };
    const makeCargoHome = (dir: string) => {
      mkdirSync(dir);
      writeFileSync(join(dir, 'config.toml'), '');
    };
    beforeEach(() => makeCargoHome(cargo));
    afterEach(() => {
      rmSync(join(home, '.written'), { force: true });
      rmSync(cargo, { recursive: true, force: true });
    });

    it('should be stored when other programs wrote to both meanwhile', async () => {
      const started = await laterStamp();
      writeToBoth();

      expect(await store(config, started)).toBe(true);
    });

    it('should not be stored when the Cargo home was swapped meanwhile', async () => {
      makeCargoHome(join(home, '.staged'));
      const started = await laterStamp();
      rmSync(cargo, { recursive: true });
      renameSync(join(home, '.staged'), cargo);

      expect(await store(config, started)).toBe(false);
    });
  });

  describe('and the workspace data directory', () => {
    it('should be stored when a file there is older than the call', async () => {
      const index = join(dataDir, 'nx_files_v3.nxt');
      writeFileSync(index, '');
      const started = await laterStamp();
      writeFileSync(join(dataDir, 'another-plugin.hash'), '');

      expect(await store(index, started)).toBe(true);
    });

    it('should not be stored when a file there was replaced meanwhile', async () => {
      const index = join(dataDir, 'nx_files_v3.nxt');
      const started = startStamp()!;
      writeFileSync(join(dataDir, 'staged'), '');
      renameSync(join(dataDir, 'staged'), index);

      expect(await store(index, started)).toBe(false);
    });
  });
});
