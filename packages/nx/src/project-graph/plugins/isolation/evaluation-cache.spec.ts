import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  readFileSync,
  utimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const dataDir = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return realpathSync(mkdtempSync(join(tmpdir(), 'evaluation-cache-data-')));
});
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readdirSync: vi.fn(fs.readdirSync),
    readSync: vi.fn(fs.readSync),
    statSync: vi.fn(fs.statSync),
  };
});
const hostPm = vi.hoisted(() => ({
  current: { name: 'pnpm', version: '9.0.0' } as {
    name: string;
    version: string;
  } | null,
}));
vi.mock('./read-tracing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read-tracing')>()),
  hostPackageManager: () => hostPm.current,
}));
vi.mock('../../../utils/cache-directory', () => ({
  workspaceDataDirectory: dataDir,
  workspaceDataDirectoryForWorkspace: () => dataDir,
  LOCAL_DB_NAME: 'workspace',
  sharedDataDirectory: () => dataDir,
}));
const root = vi.hoisted(() => ({ current: '/nonexistent-workspace' }));
vi.mock('../../../utils/workspace-root', () => ({
  get workspaceRoot() {
    return root.current;
  },
}));
vi.mock('../../../hasher/file-hasher', async (importOriginal) => {
  const hasher =
    await importOriginal<typeof import('../../../hasher/file-hasher')>();
  return { ...hasher, hashFile: vi.fn(hasher.hashFile) };
});
vi.mock('../../../native', async (importOriginal) => {
  const native = await importOriginal<typeof import('../../../native')>();
  return {
    ...native,
    hashFiles: vi.fn(native.hashFiles),
    pathKinds: vi.fn(native.pathKinds),
    statPaths: vi.fn(native.statPaths),
  };
});
vi.mock('../../../utils/workspace-context', () => ({
  globWithWorkspaceContext: vi.fn(async () => []),
}));

import { hashFile } from '../../../hasher/file-hasher';
import {
  hashFiles,
  pathKinds,
  PluginCache,
  statPaths,
  WorkspaceContext,
} from '../../../native';
import { removeDbConnections } from '../../../utils/db-connection';
import { globWithWorkspaceContext } from '../../../utils/workspace-context';
import {
  CreateDependenciesCache,
  CreateMetadataCache,
  CreateNodesCache,
  LoadResultCache,
  readCallTrace,
  readLoadTrace,
  startStamp,
} from './evaluation-cache';

afterAll(() => {
  removeDbConnections();
  rmSync(dataDir, { recursive: true, force: true });
});

const noEnv = { names: [], all: false };
const reads = (files: string[], probes: string[] = []) => ({
  reads: files,
  listings: [],
  probes,
  writes: [],
  spawned: false,
  loaded: [],
  env: noEnv,
});

describe('readCallTrace', () => {
  let dir: string;
  let logPath: string;
  const workerScript = resolve('/ws/node_modules/nx/plugin-worker.js');
  const markers = () => ({ logPath, workerScript });
  const write = (...lines: string[]) =>
    writeFileSync(logPath, lines.map((l) => l + '\n').join(''));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'read-call-trace-'));
    logPath = join(dir, 'worker.log');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should attribute the load phase and the call to the call', () => {
    write(
      workerScript,
      '/ws/tools/plugin.js',
      '!begin a',
      '/ws/libs/a/config.js',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')?.reads.sort()).toEqual(
      [workerScript, '/ws/libs/a/config.js', '/ws/tools/plugin.js']
        .map((p) => resolve(p))
        .sort()
    );
  });

  it('should leave out what tools keep for themselves, and only that', () => {
    const cargo = process.env.CARGO_HOME ?? join(homedir(), '.cargo');
    const m2 = join(homedir(), '.m2', 'repository');
    const compiled = process.getuid
      ? `v8-compile-cache-${process.getuid()}`
      : 'v8-compile-cache';
    const inputs = [
      join(cargo, 'config.toml'),
      join(cargo, 'registry.toml'),
      join(m2, 'org', 'example', 'parent.pom'),
      resolve('/ws/node_modules/.vite/deps/a.js'),
      join(tmpdir(), `${compiled}-other`, 'a'),
    ];
    write(
      workerScript,
      '!begin a',
      join(cargo, 'registry', 'index', 'a'),
      join(cargo, 'git', 'db', 'a'),
      join(cargo, '.package-cache'),
      join(m2, '.meta', 'a'),
      resolve('/ws/node_modules/.vite-temp/vite.config.mjs'),
      join(tmpdir(), compiled, 'a'),
      ...inputs,
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')?.reads).toEqual([
      workerScript,
      ...inputs,
    ]);
  });

  it.runIf(process.platform === 'darwin')(
    'should leave out the certificates and preferences macOS reads for a process',
    () => {
      write(
        workerScript,
        '/Users/me/Library/Keychains/login.keychain-db',
        '!probe /Users/me/Library/Preferences/com.apple.security.plist',
        '!probe /Library/Preferences/com.apple.security-common.plist',
        '/Library/Preferences/Logging/com.apple.diagnosticd.filter.plist',
        '/System/Library/Keychains/SystemTrustSettings.plist',
        '/Users/me/Library/Preferences/pnpm/rc',
        '!begin a',
        '!end a'
      );
      expect(readCallTrace(markers(), 'a')).toMatchObject({
        reads: [workerScript, '/Users/me/Library/Preferences/pnpm/rc'],
        probes: [],
      });
    }
  );

  it('should not take the call count for a path', () => {
    write('!calls: 00000001', workerScript, '!begin a', '/ws/a.js', '!end a');
    expect(readCallTrace(markers(), 'a')?.reads).toEqual(
      [workerScript, '/ws/a.js'].map((p) => resolve(p))
    );
  });

  it('should leave out reads that belong to other calls', () => {
    write(
      workerScript,
      '!begin a',
      '/ws/a.js',
      '!end a',
      '/ws/between.js',
      '!begin b',
      '/ws/b.js',
      '!end b'
    );
    expect(readCallTrace(markers(), 'b')?.reads).not.toContain(
      resolve('/ws/a.js')
    );
    expect(readCallTrace(markers(), 'b')?.reads).not.toContain(
      resolve('/ws/between.js')
    );
    expect(readCallTrace(markers(), 'b')?.reads).toContain(resolve('/ws/b.js'));
  });

  // The call that started first only gains reads. One that starts during it can
  // miss what the first loaded, so the host never traces it.
  it('should keep reads of a call that overlaps this one', () => {
    write(workerScript, '!begin a', '!begin b', '/ws/b.js', '!end b', '!end a');
    expect(readCallTrace(markers(), 'a')?.reads).toContain(resolve('/ws/b.js'));
  });

  it('should separate directory listings from reads', () => {
    write(
      workerScript,
      '!begin a',
      '!list /ws/libs',
      '/ws/libs/a.js',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')).toEqual({
      reads: [workerScript, resolve('/ws/libs/a.js')],
      listings: [resolve('/ws/libs')],
      probes: [],
      writes: [],
      spawned: false,
      loaded: [workerScript],
    });
  });

  it('should separate files written from files read', () => {
    write(
      workerScript,
      '!begin a',
      '!write /ws/tmp.mjs',
      '/ws/tmp.mjs',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')).toEqual({
      reads: [workerScript, resolve('/ws/tmp.mjs')],
      listings: [],
      probes: [],
      writes: [resolve('/ws/tmp.mjs')],
      spawned: false,
      loaded: [workerScript],
    });
  });

  it('should leave out a file a tool wrote for the plugin to read', () => {
    write(
      workerScript,
      '!begin a',
      '/ws/data/out.json',
      '!probe /ws/data/out.json',
      '/ws/data/other.json',
      '!output /ws/data/out.json',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')).toMatchObject({
      reads: [workerScript, resolve('/ws/data/other.json')],
      probes: [],
    });
  });

  it("should leave the worker's own read log out of the writes", () => {
    const own = join(dataDir, 'plugin-reads', 'worker.log');
    write(workerScript, '!begin a', `!write ${own}`, '!end a');
    expect(readCallTrace(markers(), 'a')?.writes).toEqual([]);
  });

  it('should distrust a trace whose paths are not UTF-8', () => {
    writeFileSync(
      logPath,
      Buffer.concat([
        Buffer.from(`${workerScript}\n!begin a\n/ws/`),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('.js\n!end a\n'),
      ])
    );
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it('should separate probed paths from reads', () => {
    write(
      workerScript,
      '!begin a',
      '!probe /ws/pnpm-workspace.yaml',
      '/ws/libs/a.js',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')).toEqual({
      reads: [workerScript, resolve('/ws/libs/a.js')],
      listings: [],
      probes: [resolve('/ws/pnpm-workspace.yaml')],
      writes: [],
      spawned: false,
      loaded: [workerScript],
    });
  });

  it.skipIf(process.platform === 'win32')(
    'should distrust a trace that steps out of a symlink with ..',
    () => {
      mkdirSync(join(dir, 'projects', 'pkg'), { recursive: true });
      symlinkSync(join(dir, 'projects', 'pkg'), join(dir, 'alias'));
      write(
        workerScript,
        '!begin a',
        `${dir}/alias/../settings.json`,
        '!end a'
      );
      expect(readCallTrace(markers(), 'a')).toBeNull();
    }
  );

  it.skipIf(process.platform === 'win32')(
    'should probe the real directory a .. steps out of',
    () => {
      mkdirSync(join(dir, 'real'));
      write(
        workerScript,
        '!begin a',
        `${dir}/real/../settings.json`,
        `!probe ${dir}/real/../other`,
        `!exec ${dir}/real/../tool`,
        '!end a'
      );
      expect(readCallTrace(markers(), 'a')).toEqual({
        reads: [workerScript, join(dir, 'settings.json')],
        listings: [],
        probes: [join(dir, 'real'), join(dir, 'other')],
        writes: [],
        spawned: true,
        loaded: [workerScript],
      });
    }
  );

  it.skipIf(process.platform === 'win32')(
    'should record only the missing directory a .. steps out of',
    () => {
      write(
        workerScript,
        '!begin a',
        `!probe ${dir}/${'${basedir}'}/../pom.xml`,
        '!end a'
      );
      expect(readCallTrace(markers(), 'a')).toMatchObject({
        reads: [workerScript],
        probes: [join(dir, '${basedir}')],
      });
    }
  );

  it('should distrust a trace where an open failed for a reason no fingerprint covers', () => {
    write(workerScript, '!begin a', '!failed /ws/libs/a/config.json', '!end a');
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'should ignore a failed open of a path that is noise',
    () => {
      write(workerScript, '!begin a', '!failed /dev/tty', '!end a');
      expect(readCallTrace(markers(), 'a')?.reads).toEqual([workerScript]);
    }
  );

  it('should list what the worker touched while loading as loaded', () => {
    write(
      workerScript,
      '/ws/plugin.config.json',
      '!probe /ws/nx.json',
      '!begin a',
      '/ws/libs/a.js',
      '!end a'
    );
    expect(readCallTrace(markers(), 'a')?.loaded).toEqual([
      workerScript,
      resolve('/ws/plugin.config.json'),
      resolve('/ws/nx.json'),
    ]);
  });

  describe("one worker's log read across calls", () => {
    let m: ReturnType<typeof markers>;
    const append = (...lines: string[]) =>
      appendFileSync(logPath, lines.map((l) => l + '\n').join(''));
    beforeEach(() => {
      m = markers();
      write(workerScript, '/ws/plugin.js');
    });

    it('should give each call the load and its own reads', () => {
      append('!begin a', '/ws/a.js', '!end a');
      expect(readCallTrace(m, 'a')?.reads).toEqual(
        [workerScript, '/ws/plugin.js', '/ws/a.js'].map((p) => resolve(p))
      );

      append('!begin b', '/ws/b.js', '!end b');
      expect(readCallTrace(m, 'b')?.reads).toEqual(
        [workerScript, '/ws/plugin.js', '/ws/b.js'].map((p) => resolve(p))
      );
    });

    it('should wait for a line still being written', () => {
      append('!begin a');
      appendFileSync(logPath, '/ws/libs/a/conf');
      expect(readCallTrace(m, 'a')).toBeNull();

      append('ig.json', '!end a');
      expect(readCallTrace(m, 'a')?.reads).toContain(
        resolve('/ws/libs/a/config.json')
      );
    });

    it('should merge the spans of a call that opened its markers twice', () => {
      append('!begin a', '/ws/nodes.js', '!exec /usr/bin/mvn', '!end a');
      append('/ws/between.js', '!begin a', '/ws/deps.js', '!end a');
      expect(readCallTrace(m, 'a')).toMatchObject({
        reads: [
          workerScript,
          '/ws/plugin.js',
          '/ws/nodes.js',
          '/ws/deps.js',
        ].map((p) => resolve(p)),
        spawned: true,
      });
    });

    it('should merge the spans when another call reads the log between them', () => {
      append('!begin a', '/ws/nodes.js', '!end a', '!begin b', '!end b');
      expect(readCallTrace(m, 'b')).not.toBeNull();

      append('!begin a', '/ws/deps.js', '!end a');
      expect(readCallTrace(m, 'a')?.reads).toEqual(
        expect.arrayContaining(
          ['/ws/nodes.js', '/ws/deps.js'].map((p) => resolve(p))
        )
      );
    });

    it('should keep distrusting a call whose first span was untraced', () => {
      append('!begin a', '!untraced a static binary', '!end a');
      append('!begin a', '/ws/deps.js', '!end a');
      expect(readCallTrace(m, 'a')).toBeNull();
    });

    it.skipIf(process.platform === 'win32')(
      'should distrust every call open at a line it cannot parse, and no later one',
      () => {
        writeFileSync(join(dir, 'file'), '');
        append('!begin a', '!begin b', `${dir}/file/sub/../x`, '!end a');
        expect(readCallTrace(m, 'a')).toBeNull();

        append('!end b', '!begin c', '/ws/c.js', '!end c');
        expect(readCallTrace(m, 'b')).toBeNull();
        expect(readCallTrace(m, 'c')?.reads).toContain(resolve('/ws/c.js'));
      }
    );

    it('should read each part of the log once', () => {
      vi.mocked(readSync).mockClear();
      for (let i = 0; i < 50; i++) {
        append(`!begin c${i}`, `/ws/libs/p${i}/project.json`, `!end c${i}`);
        expect(readCallTrace(m, `c${i}`)).not.toBeNull();
      }
      const requested = vi
        .mocked(readSync)
        .mock.calls.reduce((sum, call) => sum + Number(call[3]), 0);
      expect(requested).toBe(statSync(logPath).size);
    });
  });

  it('should mark a call that started a child process', () => {
    write(workerScript, '!begin a', '!exec /usr/bin/mvn', '!end a');
    expect(readCallTrace(markers(), 'a')).toEqual({
      reads: [workerScript],
      listings: [],
      probes: [],
      writes: [],
      spawned: true,
      loaded: [workerScript],
    });
  });

  it('should leave children of other calls out', () => {
    write(
      workerScript,
      '!begin a',
      '!exec /usr/bin/mvn',
      '!end a',
      '!begin b',
      '!end b'
    );
    expect(readCallTrace(markers(), 'b')?.spawned).toBe(false);
  });

  it("should leave out the daemon's own files", () => {
    const serverProcess = join(dataDir, 'd', 'server-process.json');
    write(workerScript, '!begin a', serverProcess, '/ws/a.js', '!end a');
    expect(readCallTrace(markers(), 'a')?.reads).toEqual([
      workerScript,
      resolve('/ws/a.js'),
    ]);
  });

  it('should leave out listings of /proc itself', () => {
    write(workerScript, '!begin a', '!list /proc', '!list /ws', '!end a');
    expect(readCallTrace(markers(), 'a')?.listings).toEqual(
      process.platform === 'win32'
        ? [resolve('/proc'), resolve('/ws')]
        : [resolve('/ws')]
    );
  });

  it('should distrust a trace that never saw the worker start', () => {
    write('!begin a', '/ws/a.js', '!end a');
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it('should distrust a call when the load was untraced', () => {
    write(workerScript, '!untraced /usr/bin/sudo', '!begin a', '!end a');
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it('should keep trusting a call when another call was untraced', () => {
    write(
      workerScript,
      '!begin a',
      '!untraced /usr/bin/sudo',
      '!end a',
      '!begin b',
      '!end b'
    );
    expect(readCallTrace(markers(), 'b')).not.toBeNull();
  });

  it('should distrust a trace with an untraced child', () => {
    write(workerScript, '!begin a', '!untraced /usr/bin/sudo', '!end a');
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it('should distrust a call that has not finished', () => {
    write(workerScript, '!begin a', '/ws/a.js');
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });

  it('should distrust a missing log', () => {
    expect(readCallTrace(markers(), 'a')).toBeNull();
  });
});

describe('readLoadTrace', () => {
  let dir: string;
  let logPath: string;
  const workerScript = resolve('/ws/node_modules/nx/plugin-worker.js');
  const write = (...lines: string[]) =>
    writeFileSync(logPath, lines.map((l) => l + '\n').join(''));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'read-load-trace-'));
    logPath = join(dir, 'worker.log');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should stop at the first call', () => {
    write(workerScript, '/ws/plugin.js', '!begin a', '/ws/a.js', '!end a');
    expect(readLoadTrace({ logPath, workerScript })?.reads).toEqual([
      workerScript,
      resolve('/ws/plugin.js'),
    ]);
  });

  it('should accept a load with no call yet', () => {
    write(workerScript, '/ws/plugin.js');
    expect(readLoadTrace({ logPath, workerScript })?.reads).toHaveLength(2);
  });

  it('should distrust a load with an untraced child', () => {
    write(workerScript, '!untraced /usr/bin/sudo');
    expect(readLoadTrace({ logPath, workerScript })).toBeNull();
  });
});

describe('LoadResultCache', () => {
  let dir: string;
  let pluginFile: string;
  const result = { name: 'plugin', createNodesPattern: '**/a.json' };
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  let cache: LoadResultCache<typeof result>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'load-result-cache-'));
    pluginFile = join(dir, 'plugin.js');
    writeFileSync(pluginFile, 'module.exports = {}');
    cache = new LoadResultCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    delete process.env.NX_LOAD_TEST;
    delete process.env.LOAD_CACHE_TEST;
  });

  it('should still answer when the stats it took on cannot be saved', async () => {
    cache.store(result, reads([pluginFile]), later());
    utimesSync(pluginFile, new Date(0), new Date(0));
    const markUsed = vi
      .spyOn(PluginCache.prototype, 'markUsed')
      .mockImplementation(() => {
        throw new Error('database is locked');
      });
    try {
      expect(await cache.lookup()).toEqual(result);
      expect(markUsed).toHaveBeenCalled();
    } finally {
      markUsed.mockRestore();
    }
  });

  it('should reuse the result until a file read while loading changes', async () => {
    cache.store(result, reads([pluginFile]), later());
    expect(await cache.lookup()).toEqual(result);

    writeFileSync(pluginFile, 'module.exports = { changed: true }');
    expect(await cache.lookup()).toBeNull();
  });

  it('should miss when a path probed while loading appears', async () => {
    const flag = join(dir, 'FLAG');
    cache.store(result, reads([pluginFile], [flag]), later());
    expect(await cache.lookup()).toEqual(result);

    writeFileSync(flag, '');
    expect(await cache.lookup()).toBeNull();
  });

  it('should miss when the NX_ environment changes', async () => {
    cache.store(result, reads([pluginFile]), later());
    expect(await cache.lookup()).toEqual(result);

    process.env.NX_LOAD_TEST = '1';
    expect(await cache.lookup()).toBeNull();
  });

  it.each([
    'NX_ANALYTICS_SESSION_ID',
    'NX_INVOCATION_ANCESTOR_PIDS',
    'NX_BASE',
    'NX_HEAD',
    'NX_CI_EXECUTION_ID',
    'NX_CLOUD_WORKER_ID',
    'NX_WORKSPACE_REPO_KEY',
    'NX_VERBOSE_LOGGING',
  ])('should still hit when %s changes', async (name) => {
    vi.stubEnv(name, 'one');
    cache.store(result, reads([pluginFile]), later());

    vi.stubEnv(name, 'two');
    expect(await cache.lookup()).toEqual(result);
  });

  it('should still hit with --verbose when loading read the logging level', async () => {
    const env = { names: ['NX_VERBOSE_LOGGING'], all: false };
    cache.store(result, { ...reads([pluginFile]), env }, later());

    vi.stubEnv('NX_VERBOSE_LOGGING', 'true');
    expect(await cache.lookup()).toEqual(result);
  });

  it('should miss when NX_BASE changes and loading read it', async () => {
    const env = { names: ['NX_BASE'], all: false };
    vi.stubEnv('NX_BASE', 'one');
    cache.store(result, { ...reads([pluginFile]), env }, later());
    expect(await cache.lookup()).toEqual(result);

    vi.stubEnv('NX_BASE', 'two');
    expect(await cache.lookup()).toBeNull();
  });

  it.each([undefined, 'one'])(
    'should hit in a new analytics session after loading started a child in session %s',
    async (session) => {
      vi.stubEnv('NX_ANALYTICS_SESSION_ID', session);
      cache.store(result, { ...reads([pluginFile]), spawned: true }, later());

      vi.stubEnv('NX_ANALYTICS_SESSION_ID', 'two');
      expect(await cache.lookup()).toEqual(result);
    }
  );

  it('should not store when a file changed while loading', async () => {
    cache.store(result, reads([pluginFile]), 0n);
    expect(await cache.lookup()).toBeNull();
  });

  it('should miss when a variable read while loading changes', async () => {
    process.env.LOAD_CACHE_TEST = 'a';
    cache.store(
      result,
      {
        ...reads([pluginFile]),
        env: { names: ['LOAD_CACHE_TEST'], all: false },
      },
      later()
    );
    expect(await cache.lookup()).toEqual(result);

    process.env.LOAD_CACHE_TEST = 'b';
    expect(await cache.lookup()).toBeNull();
  });

  it('should miss on any variable change when loading started a child', async () => {
    cache.store(result, { ...reads([pluginFile]), spawned: true }, later());
    expect(await cache.lookup()).toEqual(result);

    process.env.LOAD_CACHE_TEST = 'changed';
    expect(await cache.lookup()).toBeNull();
  });

  it('should leave plugin cache files out', async () => {
    const pluginCache = join(dataDir, 'load-plugin.hash');
    writeFileSync(pluginCache, '{}');
    cache.store(result, reads([pluginFile, pluginCache]), later());
    writeFileSync(pluginCache, '{"rewritten":true}');
    expect(await cache.lookup()).toEqual(result);
  });
});

describe('CreateNodesCache', () => {
  let dir: string;
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ws' };
  const results = [['plugin', 'a/config.js', { projects: {} }]] as const;
  const configFiles = ['a/config.js', 'b/config.js'];
  // Stored inputs must predate the call, so calls "start" in the future.
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const t = (
    reads: string[],
    listings: string[] = [],
    writes: string[] = [],
    probes: string[] = []
  ) => ({
    reads,
    listings,
    probes,
    writes,
    spawned: false,
    loaded: [],
    env: noEnv,
  });
  let cache: CreateNodesCache;
  let a: string;
  let b: string;

  beforeEach(() => {
    // Other programs write to the temp directory, which would look like `dir`
    // moving once a call writes in it.
    dir = join(mkdtempSync(join(tmpdir(), 'evaluation-cache-')), 'ws');
    mkdirSync(dir);
    a = join(dir, 'a.txt');
    b = join(dir, 'b.txt');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    cache = new CreateNodesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
  });
  afterEach(() => {
    rmSync(dirname(dir), { recursive: true, force: true });
    delete process.env.EVAL_CACHE_READ;
    delete process.env.EVAL_CACHE_UNREAD;
    delete process.env.TERM_SESSION_ID;
    delete process.env.GITHUB_REF;
  });

  // A call start the filesystem clock dates after `file`'s last change.
  const stampAfter = async (file: string) => {
    const { mtimeNs, ctimeNs } = statSync(file, { bigint: true });
    const last = mtimeNs > ctimeNs ? mtimeNs : ctimeNs;
    let stamp = startStamp()!;
    while (stamp <= last) {
      await new Promise((r) => setTimeout(r, 1));
      stamp = startStamp()!;
    }
    return stamp;
  };

  const withEnv = (names: string[], all = false) => ({
    ...t([a]),
    env: { names, all },
  });

  it('should miss when the package manager the host passed the plugin changes', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv(['NX_PLUGIN_WORKER_PACKAGE_MANAGER']),
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    const before = hostPm.current;
    hostPm.current = { name: 'pnpm', version: '10.0.0' };
    try {
      expect(await cache.lookup(configFiles, context)).toBeNull();
    } finally {
      hostPm.current = before;
    }
  });

  it('should miss when a variable the plugin read changes', async () => {
    process.env.EVAL_CACHE_READ = 'a';
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv(['EVAL_CACHE_READ']),
      later(),
      true
    );
    process.env.EVAL_CACHE_UNREAD = 'changed';
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    process.env.EVAL_CACHE_READ = 'b';
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should carry variables read forward from the previous entry', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv(['EVAL_CACHE_READ']),
      later(),
      true
    );
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv([]),
      later(),
      false
    );
    process.env.EVAL_CACHE_READ = 'set';
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should miss on any variable change when the plugin enumerated them', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv([], true),
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    process.env.EVAL_CACHE_UNREAD = 'changed';
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should miss on any variable change when the plugin started a child', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      { ...withEnv([]), spawned: true },
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    process.env.EVAL_CACHE_UNREAD = 'changed';
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should keep keying on every variable after a call that started a child', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      { ...withEnv([]), spawned: true },
      later(),
      true
    );
    await cache.store(
      configFiles,
      context,
      [...results],
      withEnv([]),
      later(),
      false
    );
    process.env.EVAL_CACHE_UNREAD = 'changed';
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  describe('that read the workspace file index', () => {
    let workspace: string;
    let index: string;
    const gather = async () => {
      const files = new WorkspaceContext(workspace, dataDir);
      await files.ready();
    };
    const store = async () =>
      cache.store(
        configFiles,
        context,
        [...results],
        t([index]),
        later(),
        true
      );

    beforeEach(async () => {
      workspace = join(dir, 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'a.txt'), 'a');
      await gather();
      index = join(
        dataDir,
        readdirSync(dataDir).find((f) => f.endsWith('.nxt'))!
      );
    });
    afterEach(() => rmSync(index, { force: true }));

    it('should hit once the index is rewritten with the same files', async () => {
      expect(await store()).toBe(true);
      const before = readFileSync(index);
      utimesSync(join(workspace, 'a.txt'), 1, 1);
      await gather();

      expect(readFileSync(index).equals(before)).toBe(false);
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });

    it('should miss once a file in the index changes', async () => {
      expect(await store()).toBe(true);
      writeFileSync(join(workspace, 'a.txt'), 'changed');
      await gather();

      expect(await cache.lookup(configFiles, context)).toBeNull();
    });
  });

  describe('that could not be stored', () => {
    const same = () =>
      new CreateNodesCache('unstorable-plugin', 0, 'plugin', 'plugin.js');

    it('should not be tried again right away, also by a later process', async () => {
      expect(same().isUnstorable()).toBe(false);
      same().recordUnstored(false);
      expect(same().isUnstorable()).toBe(true);
    });

    it('should wait longer for a call that can never be stored', async () => {
      const record = vi.spyOn(PluginCache.prototype, 'recordFailure');
      const registry = join(dir, 'daemon', '8.14.3', 'registry.bin');
      mkdirSync(dirname(registry), { recursive: true });
      writeFileSync(registry, '');
      try {
        cache.recordUnstored(false);
        cache.recordUnstored(true);
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a, registry]),
          later(),
          true
        );
        cache.recordUnstored(false);
        expect(record.mock.calls.map(([, , lasting]) => lasting)).toEqual([
          false,
          true,
          true,
        ]);
      } finally {
        record.mockRestore();
      }
    });

    it('should be tried again once an entry is stored', async () => {
      const store = same();
      store.recordUnstored(false);
      await store.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        true
      );
      expect(same().isUnstorable()).toBe(false);
    });
  });

  describe('on the daemon', () => {
    beforeEach(() => {
      global.NX_DAEMON = true;
    });
    afterEach(() => {
      delete global.NX_DAEMON;
    });

    it('should ignore variables that never reach the daemon', async () => {
      process.env.TERM_SESSION_ID = 'one';
      await cache.store(
        configFiles,
        context,
        [...results],
        withEnv(['TERM_SESSION_ID']),
        later(),
        true
      );
      process.env.TERM_SESSION_ID = 'two';
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });

    it('should ignore them when the plugin enumerated variables', async () => {
      process.env.TERM_SESSION_ID = 'one';
      await cache.store(
        configFiles,
        context,
        [...results],
        withEnv([], true),
        later(),
        true
      );
      process.env.TERM_SESSION_ID = 'two';
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });
  });

  describe('without the daemon', () => {
    it('should miss when a variable that never reaches the daemon changes', async () => {
      process.env.GITHUB_REF = 'refs/heads/one';
      await cache.store(
        configFiles,
        context,
        [...results],
        withEnv(['GITHUB_REF']),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      process.env.GITHUB_REF = 'refs/heads/two';
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss on such a change when the plugin enumerated variables', async () => {
      process.env.GITHUB_REF = 'refs/heads/one';
      await cache.store(
        configFiles,
        context,
        [...results],
        withEnv([], true),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      process.env.GITHUB_REF = 'refs/heads/two';
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss on such a change when the plugin started a child', async () => {
      process.env.GITHUB_REF = 'refs/heads/one';
      await cache.store(
        configFiles,
        context,
        [...results],
        { ...withEnv([]), spawned: true },
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      process.env.GITHUB_REF = 'refs/heads/two';
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });
  });

  it('should compare the content of an input edited in the timestamp tick it was stored in', async () => {
    writeFileSync(a, 'one');
    const before = statSync(a, { bigint: true });
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a]),
      later(),
      true
    );

    // A same-size edit in the same tick leaves the stat as it was.
    writeFileSync(a, 'two');
    const real = vi.mocked(statSync).getMockImplementation()!;
    vi.mocked(statSync).mockImplementation(((path, options) =>
      path === a ? before : real(path, options)) as typeof statSync);
    try {
      expect(await cache.lookup(configFiles, context)).toBeNull();
    } finally {
      vi.mocked(statSync).mockImplementation(real);
    }
  });

  describe('with inputs the worker read while loading', () => {
    // `a` changes after the worker loaded it and before the call started.
    const editedBetweenLoadAndCall = async () => {
      const loadStartedNs = await stampAfter(b);
      writeFileSync(a, 'edited after the worker read it');
      return { loadStartedNs, callStartedNs: await stampAfter(a) };
    };

    it('should not store when one changed after the load started', async () => {
      const { loadStartedNs, callStartedNs } = await editedBetweenLoadAndCall();
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          { ...t([a, b]), loaded: [a], loadStartedNs },
          callStartedNs,
          true
        )
      ).toBe(false);
    });

    it('should store when only an input read by the call itself changed before it', async () => {
      const { loadStartedNs, callStartedNs } = await editedBetweenLoadAndCall();
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          { ...t([a, b]), loaded: [b], loadStartedNs },
          callStartedNs,
          true
        )
      ).toBe(true);
    });

    it('should not store without the time the load started', async () => {
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          { ...t([a, b]), loaded: [a] },
          later(),
          true
        )
      ).toBe(false);
    });
  });

  it('should not store when an input is edited between its stat and its hash', async () => {
    const real = vi.mocked(hashFiles).getMockImplementation()!;
    vi.mocked(hashFiles).mockImplementationOnce((paths) => {
      writeFileSync(a, 'edited after the stat');
      return real(paths);
    });
    expect(
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        true
      )
    ).toBe(false);
    expect(readFileSync(a, 'utf8')).toBe('edited after the stat');
  });

  it('should reuse results until an input changes', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a, b]),
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    writeFileSync(b, 'changed');
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  describe('a directory renamed into place while the call ran', () => {
    const inPkg = () => join(dir, 'pkg', 'package.json');
    beforeEach(() => {
      mkdirSync(join(dir, 'staged', 'src'), { recursive: true });
      writeFileSync(join(dir, 'staged', 'package.json'), '{}');
    });

    it.each([
      ['checked for a file in it', () => t([a], [], [], [inPkg()])],
      [
        'checked for a directory in it',
        () => t([a], [], [], [join(dir, 'pkg', 'src')]),
      ],
      ['read a file in it', () => t([inPkg()])],
      ['listed it', () => t([a], [dirname(inPkg())])],
    ])('should not store a call that %s', async (_, call) => {
      const started = await stampAfter(join(dir, 'staged', 'package.json'));
      renameSync(join(dir, 'staged'), join(dir, 'pkg'));

      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          call(),
          started,
          true
        )
      ).toBe(false);
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    // Each call also looks for something missing there in the steps before the
    // rename, which dates the directory.
    it.each([
      [
        'listed a directory in it',
        hashFiles,
        () => t([a, join(dir, 'pkg', 'gone')], [join(dir, 'pkg', 'src')]),
      ],
      [
        'checked for a file in it',
        pathKinds,
        () =>
          t(
            [a, join(dir, 'pkg', 'gone')],
            [join(dir, 'pkg', 'src')],
            [],
            [inPkg()]
          ),
      ],
    ])(
      'should not store a call that %s when it moves during the checks',
      async (_, step, call) => {
        const started = await stampAfter(join(dir, 'staged', 'package.json'));
        const mock = vi.mocked(step as (paths: string[]) => string[]);
        const run = mock.getMockImplementation()!;
        mock.mockImplementationOnce((paths) => {
          renameSync(join(dir, 'staged'), join(dir, 'pkg'));
          return run(paths);
        });

        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            call(),
            started,
            true
          )
        ).toBe(false);
        expect(existsSync(inPkg())).toBe(true);
      }
    );

    it('should store a call that started after it', async () => {
      renameSync(join(dir, 'staged'), join(dir, 'pkg'));

      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [], [inPkg()]),
          await stampAfter(join(dir, 'pkg')),
          true
        )
      ).toBe(true);
    });
  });

  describe('probes', () => {
    it('should miss when a probed path appears', async () => {
      const flag = join(dir, 'FLAG');
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [flag]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      writeFileSync(flag, '');
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss when a probed file becomes a directory', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([], [], [], [b]),
        later(),
        true
      );
      rmSync(b);
      mkdirSync(b);
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it.skipIf(process.platform === 'win32')(
      'should miss when a probed file becomes executable',
      async () => {
        chmodSync(b, 0o644);
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [], [b]),
          later(),
          true
        );
        expect(await cache.lookup(configFiles, context)).toEqual(results);

        chmodSync(b, 0o755);
        expect(await cache.lookup(configFiles, context)).toBeNull();
      }
    );

    it.skipIf(process.platform === 'win32')(
      'should miss when a file it read and probed becomes executable',
      async () => {
        chmodSync(b, 0o644);
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a, b], [], [], [b]),
          later(),
          true
        );
        expect(await cache.lookup(configFiles, context)).toEqual(results);

        chmodSync(b, 0o755);
        expect(await cache.lookup(configFiles, context)).toBeNull();
      }
    );

    it('should miss when a probed symlink is pointed elsewhere', async () => {
      const link = join(dir, 'link.js');
      symlinkSync(a, link);
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [link]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      rmSync(link);
      symlinkSync(b, link);
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss when the target of a dangling probed symlink appears', async () => {
      const link = join(dir, 'link.js');
      const target = join(dir, 'target.js');
      symlinkSync(target, link);
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [link]),
        later(),
        true
      );
      writeFileSync(target, '');
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss when an empty file that was only probed gets content', async () => {
      writeFileSync(b, '');
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [b]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      writeFileSync(b, 'name: app');
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should hit when a file that was only probed is touched without changing', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [b]),
        later(),
        true
      );
      const future = new Date(Date.now() + 60_000);
      utimesSync(b, future, future);
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });

    it('should carry probes forward from the previous entry', async () => {
      const flag = join(dir, 'FLAG');
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [flag]),
        later(),
        true
      );
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        false
      );
      writeFileSync(flag, '');
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should not store when a probed path appeared during the call', async () => {
      const flag = join(dir, 'FLAG');
      const started = await stampAfter(a);
      writeFileSync(flag, '');
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [], [flag]),
          started,
          true
        )
      ).toBe(false);
    });

    it('should miss when a directory that was both opened and probed is removed', async () => {
      const sub = join(dir, 'sub');
      mkdirSync(sub);
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a, sub], [], [], [sub]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      rmSync(sub, { recursive: true });
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should record what a probe saw when the path appears as it is checked', async () => {
      const flag = join(dir, 'FLAG');
      const started = await stampAfter(a);
      const realStat = vi.mocked(statPaths).getMockImplementation()!;
      let created = false;
      vi.mocked(statPaths).mockImplementation((paths, followLinks) => {
        const result = realStat(paths, followLinks);
        if (paths.includes(dir) && !created) {
          created = true;
          writeFileSync(flag, '');
        }
        return result;
      });
      try {
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [], [flag]),
          started,
          true
        );
      } finally {
        vi.mocked(statPaths).mockImplementation(realStat);
      }
      expect(created).toBe(true);
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should watch a probed plugin cache rather than key on it', async () => {
      const pluginCache = join(dataDir, 'jest-options.hash');
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [], [pluginCache]),
        later(),
        true
      );
      writeFileSync(pluginCache, '{}');
      expect(await cache.lookup(configFiles, context)).toEqual(results);
      expect(cache.canCarryForward()).toBe(false);
      rmSync(pluginCache);
    });
  });

  it('should miss when the matched config files change', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a]),
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);
    expect(await cache.lookup(['a/config.js'], context)).toBeNull();
  });

  // A plugin's own cache answers unchanged projects without reading them.
  it('should carry inputs forward from the previous entry', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a, b]),
      later(),
      true
    );
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a]),
      later(),
      false
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    writeFileSync(b, 'changed');
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should not store a run made with plugin caches on and nothing to build on', async () => {
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a]),
      later(),
      false
    );
    expect(cache.canCarryForward()).toBe(false);
  });

  it('should leave plugin cache files out of the inputs', async () => {
    const pluginCache = join(dataDir, 'plugin.hash');
    writeFileSync(pluginCache, '{}');
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a], [], [pluginCache]),
      later(),
      true
    );
    expect(
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a, pluginCache]),
        later(),
        false
      )
    ).toBe(true);
    writeFileSync(pluginCache, '{"rewritten":true}');
    expect(await cache.lookup(configFiles, context)).toEqual(results);
  });

  it('should not store a plugin that reads its own cache with caches off', async () => {
    const pluginCache = join(dataDir, 'gradle.json');
    writeFileSync(pluginCache, '{}');
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a, pluginCache]),
      later(),
      true
    );
    expect(cache.canCarryForward()).toBe(false);
  });

  describe('a cache file the plugin wrote with caches off', () => {
    const own = join(dataDir, 'own-nodes.json');
    afterEach(() => rmSync(own, { force: true }));
    const readOwn = (startedNs: bigint, writes: string[]) =>
      cache.store(
        configFiles,
        context,
        [...results],
        t([a, own], [], writes),
        startedNs,
        true
      );

    it('should let a call that created it read it back', async () => {
      const started = await stampAfter(a);
      writeFileSync(own, '{}');
      expect(await readOwn(started, [own])).toBe(true);
    });

    it('should not store a call that read one another process created', async () => {
      const started = await stampAfter(a);
      writeFileSync(own, '{}');
      expect(await readOwn(started, [])).toBe(false);
    });

    it('should not store a call that rewrote one already there', async () => {
      writeFileSync(own, '{}');
      const started = await stampAfter(a);
      writeFileSync(own, '{"new":true}');
      expect(await readOwn(started, [own])).toBe(false);
    });
  });

  it.each([
    ['Gradle', join('daemon', '8.14.3')],
    ['mvnd', join('mvnd', 'registry', '1.0.2')],
  ])('should not store a call that used a %s daemon', async (_, below) => {
    const registry = join(dir, below, 'registry.bin');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, '');
    expect(
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a, registry]),
        later(),
        true
      )
    ).toBe(false);
  });

  describe('carrying inputs forward', () => {
    it("should not watch the worker's own read log", async () => {
      const logDir = join(dataDir, 'plugin-reads');
      mkdirSync(logDir, { recursive: true });
      const logPath = join(logDir, 'worker.log');
      const workerScript = join(dir, 'plugin-worker.js');
      writeFileSync(
        logPath,
        [workerScript, '!begin a', a, `!write ${logPath}`, '!end a', ''].join(
          '\n'
        )
      );
      const trace = readCallTrace({ logPath, workerScript }, 'a')!;
      await cache.store(
        configFiles,
        context,
        [...results],
        { ...trace, env: noEnv, loadStartedNs: later() },
        later(),
        true
      );

      rmSync(logPath);
      expect(cache.canCarryForward()).toBe(true);
    });

    describe('an input the call did not read again', () => {
      const store = (
        call: ReturnType<typeof t> & { loadStartedNs?: bigint },
        startedNs: bigint,
        bypassed: boolean
      ) =>
        cache.store(
          configFiles,
          context,
          [...results],
          call,
          startedNs,
          bypassed
        );

      it('should not store once it changed, since the worker may hold the old version', async () => {
        expect(await store(t([a]), later(), true)).toBe(true);
        writeFileSync(a, 'edited after the first call read it');

        expect(await store(t([b]), await stampAfter(a), false)).toBe(false);
      });

      it('should store once it changed before the worker started', async () => {
        expect(await store(t([a]), later(), true)).toBe(true);
        writeFileSync(a, 'edited before the worker started');
        const loadStartedNs = await stampAfter(a);

        expect(
          await store({ ...t([b]), loadStartedNs }, loadStartedNs, false)
        ).toBe(true);
      });

      // Moving an older file or directory into place leaves its times alone.
      describe('moved into place', () => {
        const link = () => join(dir, 'link');
        const swapDir = () => {
          renameSync(join(dir, 'v1'), join(dir, 'old'));
          renameSync(join(dir, 'v2'), join(dir, 'v1'));
        };
        const retarget = () => {
          rmSync(link());
          symlinkSync(join(dir, 'v2'), link());
        };
        beforeEach(() => {
          for (const version of ['v1', 'v2']) {
            mkdirSync(join(dir, version));
            writeFileSync(join(dir, version, 'config.json'), version);
          }
          symlinkSync(join(dir, 'v1'), link());
        });

        const moves: Array<
          [string, () => ReturnType<typeof t>, () => void, () => string]
        > = [
          [
            'a file in a renamed directory',
            () => t([join(dir, 'v1', 'config.json')]),
            swapDir,
            () => join(dir, 'v1'),
          ],
          [
            'a file behind a retargeted symlink',
            () => t([join(link(), 'config.json')]),
            retarget,
            () => dir,
          ],
          [
            'a file behind a symlink to a renamed directory',
            () => t([join(link(), 'config.json')]),
            swapDir,
            () => join(dir, 'v1'),
          ],
          [
            'a retargeted symlink',
            () => t([a], [], [], [link()]),
            retarget,
            () => dir,
          ],
        ];

        it.each(moves)(
          'should not store %s while the worker ran',
          async (_, first, move, moved) => {
            expect(await store(first(), later(), true)).toBe(true);
            const loadStartedNs = await stampAfter(dir);
            move();

            expect(
              await store(
                { ...t([b]), loadStartedNs },
                await stampAfter(moved()),
                false
              )
            ).toBe(false);
          }
        );

        it.each(moves)(
          'should store %s before the worker started',
          async (_, first, move, moved) => {
            expect(await store(first(), later(), true)).toBe(true);
            move();
            const loadStartedNs = await stampAfter(moved());

            expect(
              await store({ ...t([b]), loadStartedNs }, loadStartedNs, false)
            ).toBe(true);
          }
        );
      });

      it('should store when the call read the changed input itself', async () => {
        expect(await store(t([a]), later(), true)).toBe(true);
        writeFileSync(a, 'edited after the first call read it');

        expect(await store(t([a, b]), await stampAfter(a), false)).toBe(true);
      });

      it('should store while it is unchanged', async () => {
        expect(await store(t([a]), later(), true)).toBe(true);

        expect(await store(t([b]), later(), false)).toBe(true);
      });

      it('should not store once a listing it carries changed', async () => {
        expect(await store(t([a], [dir]), later(), true)).toBe(true);
        writeFileSync(join(dir, 'added.txt'), '');

        expect(await store(t([a]), await stampAfter(dir), false)).toBe(false);
      });

      it('should not store once a path it checked for appeared', async () => {
        const checked = join(dir, 'checked.json');
        expect(await store(t([a], [], [], [checked]), later(), true)).toBe(
          true
        );
        writeFileSync(checked, '{}');

        expect(await store(t([a]), await stampAfter(dir), false)).toBe(false);
      });

      it('should store again from a call that reads everything after one went away', async () => {
        expect(await store(t([a, b]), later(), true)).toBe(true);
        rmSync(b);

        expect(await store(t([a]), await stampAfter(dir), false)).toBe(false);
        expect(await store(t([a]), later(), true)).toBe(true);
      });
    });

    const pluginCache = join(dataDir, 'vite-options.hash');
    beforeEach(() => writeFileSync(pluginCache, '{}'));
    afterEach(() => rmSync(pluginCache, { force: true }));

    it('should stop once a call it did not record rewrote a cache the plugin wrote', async () => {
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [pluginCache]),
          later(),
          true
        )
      ).toBe(true);
      expect(cache.canCarryForward()).toBe(true);

      writeFileSync(pluginCache, '{"filled":"elsewhere"}');
      expect(cache.canCarryForward()).toBe(false);
      // The entry's own inputs still describe its results.
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });

    it('should keep watching a cache the plugin read in an earlier call', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [], [pluginCache]),
        later(),
        true
      );
      expect(
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a, pluginCache]),
          later(),
          false
        )
      ).toBe(true);
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        false
      );
      expect(cache.canCarryForward()).toBe(true);

      rmSync(pluginCache);
      expect(cache.canCarryForward()).toBe(false);
    });

    describe('a plugin cache no recorded call wrote', () => {
      // Filled by a run this cache did not see: renamed into place, written
      // where the tracer misses it, or a new file per key.
      const other = join(dataDir, 'vite-other-key.hash');
      beforeEach(async () => {
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [pluginCache]),
          later(),
          true
        );
        writeFileSync(other, '{"filled":"elsewhere"}');
      });
      afterEach(() => rmSync(other, { force: true }));

      it('should not store a call that read it', async () => {
        expect(cache.canCarryForward()).toBe(true);
        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a, other]),
            later(),
            false
          )
        ).toBe(false);
      });

      it('should not store a call that read it, even when the call rewrote it', async () => {
        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a, other], [], [other]),
            later(),
            false
          )
        ).toBe(false);
      });

      it('should not store a call that found it by checking', async () => {
        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a], [], [], [other]),
            later(),
            false
          )
        ).toBe(false);
      });

      it('should store a call that checked for it and then wrote it', async () => {
        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a], [], [other], [other]),
            later(),
            false
          )
        ).toBe(true);
      });

      it('should know a cache it recorded under the workspace root', async () => {
        const original = root.current;
        root.current = dataDir;
        try {
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a], [], [pluginCache, other]),
            later(),
            true
          );
          expect(
            await cache.store(
              configFiles,
              context,
              [...results],
              t([a, other]),
              later(),
              false
            )
          ).toBe(true);
        } finally {
          root.current = original;
        }
      });

      it('should watch it once a call with plugin caches off wrote it', async () => {
        await cache.store(
          configFiles,
          context,
          [...results],
          t([a], [], [pluginCache, other]),
          later(),
          true
        );
        expect(
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a, other]),
            later(),
            false
          )
        ).toBe(true);
      });
    });

    it('should stop once the baseline is forgotten, while the entry still holds', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        true
      );
      cache.forget();
      expect(cache.canCarryForward()).toBe(false);
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });
  });

  it('should not store when an input was written during the call', async () => {
    await cache.store(configFiles, context, [...results], t([a]), 0n, true);
    expect(cache.canCarryForward()).toBe(false);
  });

  it('should ignore link count changes to a hardlinked input', async () => {
    const storeCopy = join(dir, 'store-copy.txt');
    linkSync(a, storeCopy);
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a]),
      later(),
      true
    );
    linkSync(a, join(dir, 'another-install.txt'));
    rmSync(join(dir, 'another-install.txt'));
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    writeFileSync(storeCopy, 'changed');
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should record a read file that is gone as absent', async () => {
    const gone = join(dir, 'gone.txt');
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a, gone]),
      later(),
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    writeFileSync(gone, 'back');
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  it('should not store when an input was removed during the call', async () => {
    const started = startStamp()!;
    rmSync(b);
    await cache.store(
      configFiles,
      context,
      [...results],
      t([b]),
      started,
      true
    );
    expect(cache.canCarryForward()).toBe(false);
  });

  it('should record a temporary file the call wrote and removed as absent', async () => {
    const started = await stampAfter(a);
    const temp = join(dir, 'config.timestamp-1.mjs');
    writeFileSync(temp, 'export default {}');
    rmSync(temp);
    await cache.store(
      configFiles,
      context,
      [...results],
      t([a, temp], [], [temp]),
      started,
      true
    );
    expect(await cache.lookup(configFiles, context)).toEqual(results);

    writeFileSync(temp, 'back');
    expect(await cache.lookup(configFiles, context)).toBeNull();
  });

  describe('listings', () => {
    let listed: string;

    beforeEach(() => {
      listed = join(dir, 'listed');
      mkdirSync(listed);
      writeFileSync(join(listed, 'one.txt'), '1');
    });

    it('should miss when a listed directory gains an entry', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [listed]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      writeFileSync(join(listed, 'two.txt'), '2');
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should miss when a listed entry becomes a directory of the same name', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [listed]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      rmSync(join(listed, 'one.txt'));
      mkdirSync(join(listed, 'one.txt'));
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'should miss when a directory it could not list becomes readable',
      async () => {
        chmodSync(listed, 0o300);
        try {
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a], [listed]),
            later(),
            true
          );
          expect(await cache.lookup(configFiles, context)).toEqual(results);
        } finally {
          chmodSync(listed, 0o755);
        }
        expect(await cache.lookup(configFiles, context)).toBeNull();
      }
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'should miss when a directory it read but could not open becomes readable',
      async () => {
        chmodSync(listed, 0o300);
        try {
          await cache.store(
            configFiles,
            context,
            [...results],
            t([a, listed]),
            later(),
            true
          );
          expect(await cache.lookup(configFiles, context)).toEqual(results);
        } finally {
          chmodSync(listed, 0o755);
        }
        expect(await cache.lookup(configFiles, context)).toBeNull();
      }
    );

    it('should ignore content changes to entries that were only listed', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [listed]),
        later(),
        true
      );
      writeFileSync(join(listed, 'one.txt'), 'changed');
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });

    it('should carry listings forward from the previous entry', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [listed]),
        later(),
        true
      );
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a]),
        later(),
        false
      );

      rmSync(join(listed, 'one.txt'));
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should not store when a listed directory changed during the call', async () => {
      await cache.store(
        configFiles,
        context,
        [...results],
        t([], [listed]),
        0n,
        true
      );
      expect(cache.canCarryForward()).toBe(false);
    });

    it('should not store when a listed directory gains an entry as it is fingerprinted', async () => {
      const started = await stampAfter(listed);
      const real = vi.mocked(readdirSync).getMockImplementation()!;
      vi.mocked(readdirSync).mockImplementationOnce(((path, options) => {
        writeFileSync(join(listed, 'two.txt'), '2');
        return real(path, options);
      }) as typeof readdirSync);

      await cache.store(
        configFiles,
        context,
        [...results],
        t([], [listed]),
        started,
        true
      );
      expect(cache.canCarryForward()).toBe(false);
    });

    it('should not store when a listed directory was removed during the call', async () => {
      const started = startStamp()!;
      rmSync(listed, { recursive: true });
      await cache.store(
        configFiles,
        context,
        [...results],
        t([], [listed]),
        started,
        true
      );
      expect(cache.canCarryForward()).toBe(false);
    });

    it('should store a listing of a directory that never existed', async () => {
      const missing = join(dir, 'missing', 'deeper');
      await cache.store(
        configFiles,
        context,
        [...results],
        t([], [missing]),
        later(),
        true
      );
      expect(await cache.lookup(configFiles, context)).toEqual(results);

      mkdirSync(missing, { recursive: true });
      expect(await cache.lookup(configFiles, context)).toBeNull();
    });

    it('should leave listings of plugin cache directories out', async () => {
      const pluginCaches = join(dataDir, 'listed-cache');
      mkdirSync(pluginCaches, { recursive: true });
      await cache.store(
        configFiles,
        context,
        [...results],
        t([a], [pluginCaches]),
        later(),
        true
      );
      writeFileSync(join(pluginCaches, 'new.hash'), '{}');
      expect(await cache.lookup(configFiles, context)).toEqual(results);
    });
  });
});

describe('stored results', () => {
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ws' };
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const named = (name: string): any => [
    ['plugin', 'a/config.js', { projects: { a: { name } } }],
  ];
  let dir: string;
  let input: string;
  let cache: CreateNodesCache;
  const store = (results: any = []) =>
    cache.store(
      ['a/config.js'],
      context,
      results,
      reads([input]),
      later(),
      true
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stored-results-'));
    input = join(dir, 'input.txt');
    writeFileSync(input, 'a');
    cache = new CreateNodesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should keep the result of each version of an input', async () => {
    await store(named('one'));
    writeFileSync(input, 'b');
    await store(named('two'));
    expect(await cache.lookup(['a/config.js'], context)).toEqual(named('two'));

    writeFileSync(input, 'a');
    expect(await cache.lookup(['a/config.js'], context)).toEqual(named('one'));
  });

  it('should miss when an entry is evicted as it is read', async () => {
    expect(await store()).toBe(true);
    vi.spyOn(PluginCache.prototype, 'result').mockReturnValue(null);

    expect(await cache.lookup(['a/config.js'], context)).toBeNull();
  });

  it('should run the plugin uncached when the database fails', async () => {
    await store();
    const fail = () => {
      throw new Error('database disk image is malformed');
    };
    for (const method of [
      'candidates',
      'baseline',
      'store',
      'forgetBaseline',
    ] as const) {
      vi.spyOn(PluginCache.prototype, method).mockImplementation(fail);
    }

    expect(await cache.lookup(['a/config.js'], context)).toBeNull();
    expect(cache.hasEntry()).toBe(false);
    expect(cache.canCarryForward()).toBe(false);
    expect(await store()).toBe(false);
    expect(() => cache.forget()).not.toThrow();
  });
});

describe('CreateNodesCache stamp', () => {
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ws' };
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  let dir: string;
  let input: string;
  let cache: CreateNodesCache;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nodes-stamp-'));
    input = join(dir, 'input.txt');
    writeFileSync(input, 'a');
    cache = new CreateNodesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should name the entry a call was stored as and answered from', async () => {
    await cache.store(
      ['a/config.js'],
      context,
      [],
      reads([input]),
      later(),
      true
    );
    const stored = cache.stamp;
    expect(stored).toEqual(expect.any(String));

    cache.stamp = null;
    expect(await cache.lookup(['a/config.js'], context)).toEqual([]);
    expect(cache.stamp).toBe(stored);
  });

  it('should stamp entries for different matched files differently', async () => {
    await cache.store(
      ['a/config.js'],
      context,
      [],
      reads([input]),
      later(),
      true
    );
    const one = cache.stamp;
    await cache.store(
      ['a/config.js', 'b/config.js'],
      context,
      [],
      reads([input]),
      later(),
      true
    );

    expect(cache.stamp).toEqual(expect.any(String));
    expect(cache.stamp).not.toBe(one);
  });

  it('should keep the stamp when a hit takes on new stats', async () => {
    await cache.store(
      ['a/config.js'],
      context,
      [],
      reads([input]),
      later(),
      true
    );
    const stored = cache.stamp;
    utimesSync(input, new Date(0), new Date(0));
    expect(await cache.lookup(['a/config.js'], context)).toEqual([]);
    expect(cache.stamp).toBe(stored);
  });

  it('should keep the stamp of a newer call when an older one is stored after it', async () => {
    const store = (files: string[], ctx: typeof context) =>
      cache.store(files, ctx, [], reads([input]), later(), true);
    await store(['b/config.js'], context);
    const [older, newer] = [{ ...context }, { ...context }];
    cache.startCall(older);
    expect(await cache.lookup(['b/config.js'], newer)).toEqual([]);
    const stamp = cache.stamp;

    expect(await store(['a/config.js'], older)).toBe(true);

    expect(stamp).toEqual(expect.any(String));
    expect(cache.stamp).toBe(stamp);
  });

  it('should keep the stamp of a newer call when an older lookup ends after it', async () => {
    const [older, newer] = [{ ...context }, { ...context }];
    await cache.store(
      ['a/config.js'],
      older,
      [],
      reads([input]),
      later(),
      true
    );
    let finish: (files: string[]) => void;
    vi.mocked(globWithWorkspaceContext).mockReturnValueOnce(
      new Promise((resolve) => (finish = resolve))
    );

    const lookup = cache.lookup(['a/config.js'], older);
    cache.startCall(newer);
    finish!([]);

    expect(await lookup).toEqual([]);
    expect(cache.stamp).toBeNull();
  });

  it('should clear the stamp on a miss', async () => {
    await cache.store(
      ['a/config.js'],
      context,
      [],
      reads([input]),
      later(),
      true
    );
    writeFileSync(input, 'changed');
    expect(await cache.lookup(['a/config.js'], context)).toBeNull();
    expect(cache.stamp).toBeNull();
  });
});

describe('CreateDependenciesCache', () => {
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const dependencies = [{ source: 'a', target: 'b', type: 'static' }] as any[];
  const file = (name: string, hash = '1') => ({ file: name, hash });
  const contextWith = (
    files: Array<{ file: string; hash: string }>,
    filesToProcess: Array<{ file: string; hash: string }> = []
  ) =>
    ({
      workspaceRoot: '/ws',
      nxJsonConfiguration: {},
      projects: { a: { root: 'a' }, b: { root: 'b' } },
      externalNodes: {},
      fileMap: { projectFileMap: { a: files }, nonProjectFiles: [] },
      filesToProcess: {
        projectFileMap: { a: filesToProcess },
        nonProjectFiles: [],
      },
    }) as any;
  let dir: string;
  let input: string;
  let cache: CreateDependenciesCache;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deps-cache-'));
    input = join(dir, 'input.ts');
    writeFileSync(input, 'import "b";');
    cache = new CreateDependenciesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('should reuse dependencies until a file it read changes', async () => {
    const context = contextWith([file('a/index.ts')]);
    await cache.store(context, dependencies, reads([input]), later(), true, [
      'fileMap',
    ]);
    expect(await cache.lookup(context)).toEqual(dependencies);

    writeFileSync(input, 'changed');
    expect(await cache.lookup(context)).toBeNull();
  });

  it('should keep reusing dependencies when a file changes that it never saw', async () => {
    await cache.store(
      contextWith([file('a/index.ts'), file('a/README.md')]),
      dependencies,
      reads([input]),
      later(),
      true,
      ['filesToProcess']
    );
    expect(
      await cache.lookup(
        contextWith([file('a/index.ts'), file('a/README.md', '2')])
      )
    ).toEqual(dependencies);
  });

  it('should miss when the file map gives a file a new hash', async () => {
    await cache.store(
      contextWith([file('a/index.ts'), file('a/README.md')]),
      dependencies,
      reads([input]),
      later(),
      true,
      ['fileMap']
    );
    expect(
      await cache.lookup(contextWith([file('a/index.ts'), file('a/README.md')]))
    ).toEqual(dependencies);
    expect(
      await cache.lookup(
        contextWith([file('a/index.ts'), file('a/README.md', '2')])
      )
    ).toBeNull();
  });

  it('should miss when a project gains a file', async () => {
    await cache.store(
      contextWith([file('a/index.ts')]),
      dependencies,
      reads([input]),
      later(),
      true,
      ['fileMap', 'filesToProcess']
    );
    expect(await cache.lookup(contextWith([file('a/index.ts')]))).toEqual(
      dependencies
    );
    expect(
      await cache.lookup(contextWith([file('a/index.ts'), file('a/new.ts')]))
    ).toBeNull();
  });

  it('should miss when the file map gains or loses a project with no files', async () => {
    const files = [file('a/index.ts')];
    const withProjects = (projectFileMap: object) => ({
      ...contextWith(files),
      fileMap: { projectFileMap, nonProjectFiles: [] },
    });
    await cache.store(
      withProjects({ a: files, b: [] }),
      dependencies,
      reads([input]),
      later(),
      true,
      ['fileMap']
    );

    expect(await cache.lookup(withProjects({ a: files, b: [] }))).toEqual(
      dependencies
    );
    expect(await cache.lookup(withProjects({ a: files }))).toBeNull();
  });

  it('should key a result to the file map as it was sent', async () => {
    const before = () => contextWith([file('a/index.ts')]);
    const sent = before();
    await cache.store(before(), dependencies, reads([input]), later(), true, [
      'fileMap',
    ]);
    writeFileSync(input, 'changed');
    expect(await cache.lookup(sent)).toBeNull();

    sent.fileMap.projectFileMap.a[0].deps = ['b'];
    cache.pinFileMap(sent);
    await cache.store(sent, dependencies, reads([input]), later(), false, [
      'fileMap',
    ]);

    expect(await cache.lookup(before())).toBeNull();
    expect(
      await cache.lookup(
        contextWith([{ ...file('a/index.ts'), deps: ['b'] } as any])
      )
    ).toEqual(dependencies);
  });

  it('should miss when it is asked to process other files', async () => {
    const files = [file('a/index.ts')];
    await cache.store(
      contextWith(files),
      dependencies,
      reads([input]),
      later(),
      true,
      ['fileMap', 'filesToProcess']
    );
    expect(
      await cache.lookup(contextWith(files, [file('a/index.ts', '2')]))
    ).toBeNull();
  });

  it('should ignore context fields the plugin never read', async () => {
    const files = [file('a/index.ts')];
    await cache.store(
      contextWith(files),
      dependencies,
      reads([input]),
      later(),
      true,
      ['projects']
    );
    expect(
      await cache.lookup(
        contextWith([...files, file('a/new.ts')], [file('a/new.ts')])
      )
    ).toEqual(dependencies);
  });

  describe('files it was asked to process', () => {
    const write = (name: string, content: string) => {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      return { path, data: { file: name, hash: hashFile(path)! } };
    };
    const contextOf = (
      files: Array<{ file: string; hash: string }>,
      toProcess: Array<{ file: string; hash: string }>
    ) => ({ ...contextWith(files, toProcess), workspaceRoot: dir });

    it('should miss when a file to process moves to another project', async () => {
      const a = write('a/index.ts', 'import "b";');
      const under = (projectFileMap: object) => ({
        ...contextOf([a.data], [a.data]),
        filesToProcess: { projectFileMap, nonProjectFiles: [] },
      });
      await cache.store(
        under({ a: [a.data] }),
        dependencies,
        reads([input, a.path]),
        later(),
        true,
        ['filesToProcess']
      );

      expect(await cache.lookup(under({ a: [a.data] }))).toEqual(dependencies);
      expect(await cache.lookup(under({ b: [a.data] }))).toBeNull();
      expect(await cache.lookup(under({ a: [a.data], b: [] }))).toBeNull();
      expect(
        await cache.lookup({
          ...under({}),
          filesToProcess: { projectFileMap: {}, nonProjectFiles: [a.data] },
        })
      ).toBeNull();
    });

    it('should key them by their hashes rather than watch them', async () => {
      const a = write('a/index.ts', 'import "b";');
      const context = contextOf([a.data], [a.data]);
      await cache.store(
        context,
        dependencies,
        reads([input, a.path]),
        later(),
        true,
        ['filesToProcess']
      );

      writeFileSync(a.path, 'import "c";');
      expect(await cache.lookup(context)).toEqual(dependencies);
    });

    it('should watch them when the plugin never read which files to process', async () => {
      const a = write('a/index.ts', 'import "b";');
      const context = contextOf([a.data], [a.data]);
      await cache.store(
        context,
        dependencies,
        reads([input, a.path]),
        later(),
        true,
        ['projects']
      );

      writeFileSync(a.path, 'import "c";');
      expect(await cache.lookup(context)).toBeNull();
    });

    it('should miss when a file an earlier call processed changes', async () => {
      const a = write('a/index.ts', 'import "b";');
      const b = write('b/index.ts', 'import "c";');
      await cache.store(
        contextOf([a.data, b.data], [a.data, b.data]),
        dependencies,
        reads([input, a.path, b.path]),
        later(),
        true,
        ['filesToProcess']
      );
      writeFileSync(a.path, 'import "d";');
      const editedA = { file: 'a/index.ts', hash: hashFile(a.path)! };
      // The plugin kept what it parsed from b, so this call reads only a.
      await cache.store(
        contextOf([editedA, b.data], [editedA]),
        dependencies,
        reads([a.path]),
        later(),
        false,
        ['filesToProcess']
      );

      writeFileSync(b.path, 'import "e";');
      const editedB = { file: 'b/index.ts', hash: hashFile(b.path)! };
      expect(
        await cache.lookup(contextOf([editedA, editedB], [editedA]))
      ).toBeNull();
      expect(
        await cache.lookup(contextOf([editedA, b.data], [editedA]))
      ).toEqual(dependencies);
    });

    it('should not store over an earlier entry whose result is gone', async () => {
      const a = write('a/index.ts', 'import "b";');
      const b = write('b/index.ts', 'import "c";');
      await cache.store(
        contextOf([a.data, b.data], [a.data, b.data]),
        dependencies,
        reads([input, a.path, b.path]),
        later(),
        true,
        ['filesToProcess']
      );
      // The result was evicted after the baseline was read.
      vi.spyOn(PluginCache.prototype, 'result').mockReturnValueOnce(null);
      writeFileSync(a.path, 'import "d";');
      const editedA = { file: 'a/index.ts', hash: hashFile(a.path)! };

      expect(
        await cache.store(
          contextOf([editedA, b.data], [editedA]),
          dependencies,
          reads([a.path]),
          later(),
          false,
          ['filesToProcess']
        )
      ).toBe(false);
      writeFileSync(b.path, 'import "e";');
      const editedB = { file: 'b/index.ts', hash: hashFile(b.path)! };
      expect(
        await cache.lookup(contextOf([editedA, editedB], [editedA]))
      ).toBeNull();
    });

    it('should hit again once a file an earlier call processed is deleted', async () => {
      const a = write('a/index.ts', 'import "b";');
      const b = write('b/index.ts', 'import "c";');
      await cache.store(
        contextOf([a.data, b.data], [a.data, b.data]),
        dependencies,
        reads([input, a.path, b.path]),
        later(),
        true,
        ['filesToProcess']
      );
      rmSync(b.path);
      const context = contextOf([a.data], []);

      expect(await cache.lookup(context)).toBeNull();
      expect(
        await cache.store(
          context,
          dependencies,
          reads([input]),
          later(),
          false,
          ['filesToProcess']
        )
      ).toBe(true);
      expect(await cache.lookup(context)).toEqual(dependencies);
    });

    it('should keep what it processed out of the record', async () => {
      const store = vi.spyOn(PluginCache.prototype, 'store');
      const a = write('a/index.ts', 'import "b";');
      await cache.store(
        contextOf([a.data], [a.data]),
        dependencies,
        reads([input, a.path]),
        later(),
        true,
        ['filesToProcess']
      );

      const { header, record, result } = store.mock.lastCall![0];
      store.mockRestore();
      expect(result).toContain('a/index.ts');
      expect(header + record).not.toContain('a/index.ts');
    });

    it('should not store when a file changed after Nx hashed it', async () => {
      const a = write('a/index.ts', 'import "b";');
      const context = contextOf([a.data], [a.data]);
      writeFileSync(a.path, 'import "c";');

      expect(
        await cache.store(
          context,
          dependencies,
          reads([input, a.path]),
          later(),
          true,
          ['filesToProcess']
        )
      ).toBe(false);
      expect(await cache.lookup(context)).toBeNull();
    });
  });

  it('should still find the entry for no changes after an edit was stored', async () => {
    const files = [file('a/index.ts')];
    const store = (toProcess: Array<{ file: string; hash: string }>) =>
      cache.store(
        contextWith(files, toProcess),
        dependencies,
        reads([input]),
        later(),
        true,
        ['filesToProcess']
      );
    await store([]);
    await store([file('a/index.ts', '2')]);
    expect(await cache.lookup(contextWith(files, []))).toEqual(dependencies);
  });

  it('should miss when the createNodes entry it replayed from changes', async () => {
    const context = contextWith([file('a/index.ts')]);
    await cache.store(
      context,
      dependencies,
      reads([input]),
      later(),
      true,
      [],
      'one'
    );
    expect(await cache.lookup(context, 'one')).toEqual(dependencies);
    expect(await cache.lookup(context, 'two')).toBeNull();
  });

  it('should hash each context field once per call, however many entries it tries', async () => {
    const files = [file('a/index.ts')];
    for (const hash of ['1', '2', '3', '4']) {
      await cache.store(
        contextWith(files, [file('a/index.ts', hash)]),
        dependencies,
        reads([input]),
        later(),
        true,
        ['projects', 'filesToProcess']
      );
    }
    let projectReads = 0;
    const context = contextWith(files, [file('a/index.ts', '5')]);
    const projects = context.projects;
    Object.defineProperty(context, 'projects', {
      get: () => {
        projectReads++;
        return projects;
      },
    });

    expect(await cache.lookup(context)).toBeNull();
    await cache.store(context, dependencies, reads([input]), later(), true, [
      'projects',
      'filesToProcess',
    ]);
    expect(projectReads).toBe(1);
  });

  it('should hash the fields plugins share once per build, however many plugins look up', async () => {
    let enumerations = 0;
    const context = contextWith([file('a/index.ts')], [file('a/index.ts')]);
    context.projects = new Proxy(context.projects, {
      ownKeys(target) {
        enumerations++;
        return Reflect.ownKeys(target);
      },
    });
    await cache.store(
      { ...context },
      dependencies,
      reads([input]),
      later(),
      true,
      ['projects']
    );
    const afterOnePlugin = enumerations;

    await cache.lookup({ ...context });
    await new CreateDependenciesCache(
      'other',
      undefined,
      'other',
      'plugin.js'
    ).lookup({
      ...context,
    });

    expect(afterOnePlugin).toBeGreaterThan(0);
    expect(enumerations).toBe(afterOnePlugin);
  });
});

describe('CreateMetadataCache', () => {
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const context = { workspaceRoot: '/ws', nxJsonConfiguration: {} };
  const graph = (deps: string[]) =>
    ({
      nodes: { a: { name: 'a', type: 'lib', data: { root: 'a' } } },
      dependencies: {
        a: deps.map((target) => ({ source: 'a', target, type: 'static' })),
      },
    }) as any;

  it('should reuse metadata until the graph changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metadata-cache-'));
    try {
      const input = join(dir, 'input.txt');
      writeFileSync(input, 'a');
      const cache = new CreateMetadataCache(
        `plugin-${Math.random()}`,
        0,
        'plugin',
        'plugin.js'
      );
      const metadata = { a: { metadata: { owners: ['x'] } } } as any;
      await cache.store(
        graph([]),
        context,
        metadata,
        reads([input]),
        later(),
        true
      );
      expect(await cache.lookup(graph([]), context)).toEqual(metadata);
      expect(await cache.lookup(graph(['b']), context)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should hash a graph once, however many plugins look it up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metadata-cache-'));
    try {
      const input = join(dir, 'input.txt');
      writeFileSync(input, 'a');
      let nodeReads = 0;
      const shared = graph([]);
      const nodes = shared.nodes;
      Object.defineProperty(shared, 'nodes', {
        enumerable: true,
        get: () => {
          nodeReads++;
          return nodes;
        },
      });
      const [first, second] = [0, 1].map(
        (index) =>
          new CreateMetadataCache(
            `plugin-${Math.random()}`,
            index,
            'plugin',
            'plugin.js'
          )
      );

      expect(await first.lookup(shared, context)).toBeNull();
      await first.store(shared, context, {}, reads([input]), later(), true);
      expect(await second.lookup(shared, context)).toBeNull();
      expect(nodeReads).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('portable entries', () => {
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ignored' };
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'portable-'));
  });
  afterEach(() => {
    root.current = '/nonexistent-workspace';
    rmSync(dir, { recursive: true, force: true });
  });

  it('should miss once the plugin resolves to another entry', async () => {
    root.current = dir;
    writeFileSync(join(dir, 'config.js'), 'one');
    const name = `plugin-${Math.random()}`;
    const at = (entry: string) =>
      new CreateNodesCache(name, 0, 'plugin', join(dir, entry, 'index.js'));
    await at('a').store(
      ['config.js'],
      context,
      [],
      reads([join(dir, 'config.js')]),
      later(),
      true
    );
    expect(await at('a').lookup(['config.js'], context)).toEqual([]);
    expect(await at('b').lookup(['config.js'], context)).toBeNull();
  });

  it('should miss under another runtime', async () => {
    root.current = dir;
    writeFileSync(join(dir, 'config.js'), 'one');
    const name = `plugin-${Math.random()}`;
    const open = () => new CreateNodesCache(name, 0, 'plugin', 'plugin.js');
    await open().store(
      ['config.js'],
      context,
      [],
      reads([join(dir, 'config.js')]),
      later(),
      true
    );
    expect(await open().lookup(['config.js'], context)).toEqual([]);

    const versions = Object.getOwnPropertyDescriptor(process, 'versions')!;
    Object.defineProperty(process, 'versions', {
      ...versions,
      value: { ...process.versions, node: '0.0.0' },
    });
    try {
      expect(await open().lookup(['config.js'], context)).toBeNull();
    } finally {
      Object.defineProperty(process, 'versions', versions);
    }
  });

  it('should hit in a copy of the workspace, by content', async () => {
    const original = join(dir, 'original');
    mkdirSync(join(original, 'a'), { recursive: true });
    writeFileSync(join(original, 'a', 'config.js'), 'one');
    root.current = original;
    const name = `plugin-${Math.random()}`;
    await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').store(
      ['a/config.js'],
      context,
      [],
      reads([join(original, 'a', 'config.js')]),
      later(),
      true
    );

    const copy = join(dir, 'copy');
    cpSync(original, copy, { recursive: true });
    utimesSync(join(copy, 'a', 'config.js'), new Date(0), new Date(0));
    root.current = copy;
    const cache = new CreateNodesCache(name, 0, 'plugin', 'plugin.js');
    expect(await cache.lookup(['a/config.js'], context)).toEqual([]);

    writeFileSync(join(copy, 'a', 'config.js'), 'two');
    expect(await cache.lookup(['a/config.js'], context)).toBeNull();
  });

  it('should miss in a copy of the workspace when the result names its root', async () => {
    const original = join(dir, 'original');
    mkdirSync(join(original, 'a'), { recursive: true });
    writeFileSync(join(original, 'a', 'config.js'), 'one');
    root.current = original;
    const name = `plugin-${Math.random()}`;
    const results = [
      [
        'plugin',
        'a/config.js',
        {
          projects: {
            a: {
              targets: { build: { options: { cwd: join(original, 'a') } } },
            },
          },
        },
      ],
    ] as any;
    await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').store(
      ['a/config.js'],
      context,
      results,
      reads([join(original, 'a', 'config.js')]),
      later(),
      true
    );
    expect(
      await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').lookup(
        ['a/config.js'],
        context
      )
    ).toEqual(results);

    const copy = join(dir, 'copy');
    cpSync(original, copy, { recursive: true });
    root.current = copy;
    expect(
      await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').lookup(
        ['a/config.js'],
        context
      )
    ).toBeNull();
  });

  it('should check probed paths in a copy of the workspace', async () => {
    const original = join(dir, 'original');
    mkdirSync(original, { recursive: true });
    writeFileSync(join(original, 'config.js'), 'one');
    root.current = original;
    const name = `plugin-${Math.random()}`;
    await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').store(
      ['config.js'],
      context,
      [],
      reads([join(original, 'config.js')], [join(original, 'FLAG')]),
      later(),
      true
    );

    const copy = join(dir, 'copy');
    cpSync(original, copy, { recursive: true });
    root.current = copy;
    const cache = new CreateNodesCache(name, 0, 'plugin', 'plugin.js');
    expect(await cache.lookup(['config.js'], context)).toEqual([]);

    writeFileSync(join(copy, 'FLAG'), '');
    expect(await cache.lookup(['config.js'], context)).toBeNull();
  });

  it('should take on the stats of a copy once its content matches', async () => {
    root.current = dir;
    const file = join(dir, 'config.js');
    writeFileSync(file, 'one');
    const name = `plugin-${Math.random()}`;
    await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').store(
      ['config.js'],
      context,
      [],
      reads([file]),
      later(),
      true
    );
    utimesSync(file, new Date(0), new Date(0));
    const cache = new CreateNodesCache(name, 0, 'plugin', 'plugin.js');
    expect(await cache.lookup(['config.js'], context)).toEqual([]);

    vi.mocked(hashFile).mockClear();
    expect(await cache.lookup(['config.js'], context)).toEqual([]);
    expect(hashFile).not.toHaveBeenCalled();
  });

  it('should store workspace paths relative to the workspace', async () => {
    root.current = dir;
    writeFileSync(join(dir, 'config.js'), 'one');
    const store = vi.spyOn(PluginCache.prototype, 'store');
    const name = `plugin-${Math.random()}`;
    await new CreateNodesCache(name, 0, 'plugin', 'plugin.js').store(
      ['config.js'],
      context,
      [],
      reads([join(dir, 'config.js')]),
      later(),
      true
    );

    const { workspaceRoot, ...shared } = store.mock.lastCall![0];
    store.mockRestore();
    expect(workspaceRoot).toBe(dir);
    expect(JSON.parse(shared.record).inputs.map(([path]) => path)).toEqual([
      'config.js',
    ]);
    expect(JSON.stringify(shared)).not.toContain(dir);
  });

  it('should rerun when a package outside the workspace changes within a version', async () => {
    root.current = join(dir, 'workspace');
    const pkg = join(dir, 'tools', 'node_modules', 'tool');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({ name: 'tool', version: '1.0.0' })
    );
    writeFileSync(join(pkg, 'index.js'), 'one');
    const cache = new CreateNodesCache(
      `plugin-${Math.random()}`,
      0,
      'plugin',
      'plugin.js'
    );
    await cache.store(
      [],
      context,
      [],
      reads([join(pkg, 'index.js')]),
      later(),
      true
    );

    // A patch-package edit keeps the version.
    writeFileSync(join(pkg, 'index.js'), 'patched');
    expect(await cache.lookup([], context)).toBeNull();
  });
});

describe('checkouts of one workspace', () => {
  const later = () => BigInt(Date.now() + 60_000) * 1_000_000n;
  const context = { nxJsonConfiguration: {}, workspaceRoot: '/ignored' };
  const named = (name: string): any => [
    ['plugin', 'config.js', { projects: { a: { name } } }],
  ];
  let dir: string;
  let plugin: string;

  // Each call works in `checkout`, as its own nx process would.
  const inCheckout = <T>(
    checkout: string,
    use: (cache: CreateNodesCache) => T
  ): T => {
    root.current = join(dir, checkout);
    return use(new CreateNodesCache(plugin, 0, 'plugin', 'plugin.js'));
  };
  const store = (checkout: string, content: string, { env = noEnv } = {}) =>
    inCheckout(checkout, (cache) => {
      const config = join(root.current, 'config.js');
      writeFileSync(config, content);
      return cache.store(
        ['config.js'],
        context,
        named(content),
        { ...reads([config]), env },
        later(),
        true
      );
    });
  const lookup = (checkout: string) =>
    inCheckout(checkout, (cache) => cache.lookup(['config.js'], context));
  const canCarryForward = (checkout: string) =>
    inCheckout(checkout, (cache) => cache.canCarryForward());

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'checkouts-'));
    plugin = `plugin-${Math.random()}`;
    for (const checkout of ['one', 'two', 'one-more']) {
      mkdirSync(join(dir, checkout));
      writeFileSync(join(dir, checkout, 'config.js'), 'same');
    }
  });
  afterEach(() => {
    root.current = '/nonexistent-workspace';
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should reuse a result another checkout stored', async () => {
    await store('one', 'same');

    expect(await lookup('two')).toEqual(named('same'));
  });

  it('should each keep the result for their own version of a file', async () => {
    await store('one', 'main');
    await store('two', 'branch');

    expect(await lookup('one')).toEqual(named('main'));
    expect(await lookup('two')).toEqual(named('branch'));
  });

  it('should each keep their own stats of a shared entry', async () => {
    await store('one', 'same');
    for (const checkout of ['one', 'two']) {
      utimesSync(join(dir, checkout, 'config.js'), new Date(0), new Date(0));
      await lookup(checkout);
    }

    vi.mocked(hashFile).mockClear();
    await lookup('one');
    await lookup('two');
    expect(hashFile).not.toHaveBeenCalled();
  });

  it('should hash a file once, however many entries it is compared with', async () => {
    await store('one', 'first');
    await store('one', 'second');
    await store('one', 'third');

    vi.mocked(hashFile).mockClear();
    expect(await lookup('two')).toBeNull();
    expect(hashFile).toHaveBeenCalledTimes(1);
  });

  it('should hash a file again when it changes between two entries', async () => {
    await store('one', 'before the edit');
    await store('one', 'another version');
    const config = join(dir, 'one', 'config.js');
    writeFileSync(config, 'before the edit');
    const real = vi.mocked(hashFile).getMockImplementation()!;
    vi.mocked(hashFile).mockImplementationOnce((path) => {
      const hash = real(path);
      writeFileSync(config, 'edited');
      return hash;
    });

    expect(await lookup('one')).toBeNull();
    expect(await lookup('one')).toBeNull();
  });

  it('should list project files once, however many entries it tries', async () => {
    const config = join(dir, 'one', 'config.js');
    for (const read of [[config], [config, dir]]) {
      await inCheckout('one', (cache) =>
        cache.store(
          ['config.js'],
          context,
          named('same'),
          reads(read),
          later(),
          true
        )
      );
    }
    vi.mocked(globWithWorkspaceContext)
      .mockClear()
      .mockResolvedValue(['added.js']);
    try {
      expect(await lookup('one')).toBeNull();
      expect(globWithWorkspaceContext).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(globWithWorkspaceContext).mockResolvedValue([]);
    }
  });

  it('should each keep the dependencies they carried processed files into', async () => {
    const file = (name: string, hash: string) => ({ file: name, hash });
    const map = (...files: Array<{ file: string; hash: string }>) => ({
      projectFileMap: { p: files },
      nonProjectFiles: [],
    });
    const open = (checkout: string) => {
      root.current = join(dir, checkout);
      return new CreateDependenciesCache(plugin, 0, 'plugin', 'plugin.js');
    };
    const contextOf = (toProcess: 'a' | 'b') => {
      const path = (name: string) => join(root.current, name);
      const files = {
        a: file('a.ts', hashFile(path('a.ts'))!),
        b: file('b.ts', hashFile(path('b.ts'))!),
      };
      return {
        workspaceRoot: root.current,
        nxJsonConfiguration: {},
        projects: {},
        externalNodes: {},
        fileMap: map(files.a, files.b),
        filesToProcess: map(files[toProcess]),
      } as any;
    };
    const edgeOf = (checkout: string) => [
      { source: checkout, target: 'p', type: 'static' } as any,
    ];
    for (const checkout of ['one', 'two']) {
      const cache = open(checkout);
      writeFileSync(join(root.current, 'a.ts'), `a in ${checkout}`);
      writeFileSync(join(root.current, 'b.ts'), 'b');
      for (const processed of ['a', 'b'] as const) {
        await cache.store(
          contextOf(processed),
          edgeOf(checkout),
          reads([join(root.current, `${processed}.ts`)]),
          later(),
          processed === 'a',
          ['filesToProcess']
        );
      }
    }

    for (const checkout of ['one', 'two']) {
      expect(await open(checkout).lookup(contextOf('b'))).toEqual(
        edgeOf(checkout)
      );
    }
  });

  it('should record inputs in one order, wherever the checkout is', async () => {
    const outside = join(dir, 'p-outside.js');
    writeFileSync(outside, '');
    const stored = vi.spyOn(PluginCache.prototype, 'store');
    // One sorts before the outside file by absolute path and one after it.
    for (const checkout of ['one', 'two']) {
      const config = join(dir, checkout, 'config.js');
      await inCheckout(checkout, (cache) =>
        cache.store(
          ['config.js'],
          context,
          named('same'),
          reads([config, outside]),
          later(),
          true
        )
      );
    }

    const [one, two] = stored.mock.calls.map(([entry]) => entry.id);
    stored.mockRestore();
    expect(one).toBe(two);
  });

  it("should not carry another checkout's inputs forward", async () => {
    await store('one', 'same');
    await lookup('two');

    expect(canCarryForward('one')).toBe(true);
    expect(canCarryForward('two')).toBe(false);
  });

  it("should leave another checkout's baseline when one forgets its own", async () => {
    await store('one', 'same');
    await store('two', 'same');
    inCheckout('two', (cache) => cache.forget());

    expect(canCarryForward('one')).toBe(true);
    expect(canCarryForward('two')).toBe(false);
    expect(await lookup('two')).toEqual(named('same'));
  });

  it('should reuse a result when a variable names a path in each checkout', async () => {
    const env = { names: ['EVAL_CACHE_READ'], all: false };
    const setEnv = (checkout: string) => {
      vi.stubEnv('NX_CHECKOUT_TEST', `key|${join(dir, checkout)}`);
      vi.stubEnv('EVAL_CACHE_READ', join(dir, checkout, 'sub'));
    };
    setEnv('one');
    await store('one', 'same', { env });
    setEnv('two');

    expect(await lookup('two')).toEqual(named('same'));
  });

  it('should miss when a variable names another directory that starts the same', async () => {
    vi.stubEnv('NX_CHECKOUT_TEST', join(dir, 'one-more'));
    await store('one', 'same');
    expect(await lookup('one')).toEqual(named('same'));

    vi.stubEnv('NX_CHECKOUT_TEST', join(dir, 'two-more'));
    expect(await lookup('two')).toBeNull();
  });

  it('should miss when a variable names another directory that ends the same', async () => {
    const elsewhere = (checkout: string) =>
      join('/data', `x${join(dir, checkout)}`);
    vi.stubEnv('NX_CHECKOUT_TEST', elsewhere('one'));
    await store('one', 'same');
    expect(await lookup('one')).toEqual(named('same'));

    vi.stubEnv('NX_CHECKOUT_TEST', elsewhere('two'));
    expect(await lookup('two')).toBeNull();
  });

  describe.each([false, true])('with the daemon %s', (onDaemon) => {
    beforeEach(() => {
      if (onDaemon) global.NX_DAEMON = true;
    });
    afterEach(() => {
      delete global.NX_DAEMON;
    });

    it('should reuse a result keyed on the whole environment', async () => {
      const env = { names: [], all: true };
      const setEnv = (checkout: string) => {
        const bin = join(dir, checkout, 'node_modules', '.bin');
        vi.stubEnv('PATH', [bin, '/usr/bin'].join(delimiter));
        vi.stubEnv('PWD', join(dir, checkout));
      };
      setEnv('one');
      await store('one', 'same', { env });
      setEnv('two');
      expect(await lookup('two')).toEqual(named('same'));

      vi.stubEnv('PATH', '/usr/bin');
      expect(await lookup('two')).toBeNull();
    });
  });
});

describe('startStamp', () => {
  // File times come from a coarser clock than performance.now(), which used
  // to date some of these writes before the call that made them.
  it('should never date a later write before the stamp', () => {
    const dir = mkdtempSync(join(tmpdir(), 'start-stamp-'));
    try {
      const file = join(dir, 'input.txt');
      for (let i = 0; i < 500; i++) {
        const stamp = startStamp();
        writeFileSync(file, String(i));
        expect(statSync(file, { bigint: true }).mtimeNs).toBeGreaterThanOrEqual(
          stamp
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
