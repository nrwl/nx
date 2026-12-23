import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginCacheStamp } from '../native';
import { removeDbConnections } from './db-connection';
import { PluginCache, safeWriteFileCache } from './plugin-cache-utils';

describe('plugin-cache-utils', () => {
  let tempDir: string;
  let cachePath: string;

  beforeEach(() => {
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'true');
    tempDir = mkdtempSync(join(tmpdir(), 'nx-cache-utils-test-'));
    cachePath = join(tempDir, 'plugin.hash');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeDbConnections();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function save(entries: Record<string, unknown>, path = cachePath) {
    const cache = new PluginCache<unknown>(path);
    for (const [key, value] of Object.entries(entries)) {
      cache.set(key, value);
    }
    cache.writeToDisk();
    return cache;
  }

  describe('PluginCache', () => {
    it('should give a new instance what an earlier one saved', () => {
      const value = { b: [1, null, 'é\u2028'], a: { nested: true } };
      save({ key: value });

      const cache = new PluginCache<typeof value>(cachePath);
      expect(cache.has('key')).toBe(true);
      expect(cache.get('key')).toEqual(value);
      expect(Object.keys(cache.get('key')!)).toEqual(['b', 'a']);
    });

    it('should tell a stored null from a missing entry', () => {
      save({ key: null });

      const cache = new PluginCache<null>(cachePath);
      expect(cache.has('key')).toBe(true);
      expect(cache.get('key')).toBeNull();
      expect(cache.has('other')).toBe(false);
      expect(cache.get('other')).toBeUndefined();
    });

    it('should return the value that was set, before and after saving', () => {
      const cache = new PluginCache<object>(cachePath);
      const value = {};
      cache.set('key', value);
      expect(cache.get('key')).toBe(value);
      cache.writeToDisk();
      expect(cache.get('key')).toBe(value);
    });

    it('should keep caches in the same directory apart', () => {
      save({ key: 1 });
      save({ key: 2 }, join(tempDir, 'other.hash'));

      expect(new PluginCache(cachePath).get('key')).toBe(1);
    });

    // Windows cannot delete an open file.
    it.skipIf(process.platform === 'win32')(
      'should start over once the database is deleted',
      () => {
        save({ key: 1 });
        const stamp = pluginCacheStamp(cachePath);
        expect(stamp).not.toBeNull();

        rmSync(tempDir, { recursive: true });
        expect(pluginCacheStamp(cachePath)).toBeNull();
        expect(new PluginCache(cachePath).has('key')).toBe(false);
        save({ key: 1 });
        expect(pluginCacheStamp(cachePath)).not.toBe(stamp);
      }
    );

    it('should keep what another instance saved', () => {
      const first = new PluginCache<number>(cachePath);
      const second = new PluginCache<number>(cachePath);
      first.set('a', 1);
      second.set('b', 2);
      first.writeToDisk();
      second.writeToDisk();

      const cache = new PluginCache<number>(cachePath);
      expect([cache.get('a'), cache.get('b')]).toEqual([1, 2]);
    });

    it('should not write when nothing was set', () => {
      save({ key: 1 });
      const stamp = pluginCacheStamp(cachePath);

      const cache = new PluginCache(cachePath);
      cache.get('key');
      cache.writeToDisk();
      expect(pluginCacheStamp(cachePath)).toBe(stamp);

      cache.set('key', 2);
      cache.writeToDisk();
      expect(pluginCacheStamp(cachePath)).not.toBe(stamp);
    });

    it('should skip an entry JSON cannot hold and save the others', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const cache = save({ circular, key: 1 });
      expect(cache.get('circular')).toBe(circular);

      const loaded = new PluginCache(cachePath);
      expect(loaded.has('circular')).toBe(false);
      expect(loaded.get('key')).toBe(1);
    });

    it('should ignore stored entries while the project graph is not cached', () => {
      save({ key: 1 });
      const loaded = new PluginCache<number>(cachePath);
      expect(loaded.get('key')).toBe(1);

      vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'false');
      expect(loaded.get('key')).toBeUndefined();
      expect(new PluginCache(cachePath).has('key')).toBe(false);

      loaded.set('other', 2);
      expect(loaded.get('other')).toBe(2);
    });

    it('should act as an empty cache when its database cannot be opened', () => {
      const file = join(tempDir, 'file');
      writeFileSync(file, '');
      const cache = new PluginCache<number>(join(file, 'plugin.hash'));

      expect(cache.get('key')).toBeUndefined();
      cache.set('key', 1);
      expect(() => cache.writeToDisk()).not.toThrow();
      expect(cache.get('key')).toBe(1);
    });

    it('should remove an old JSON cache, and leave a recent one', () => {
      writeFileSync(cachePath, '{}');
      save({ key: 1 });
      expect(existsSync(cachePath)).toBe(true);

      const eightDaysAgo = Date.now() / 1000 - 8 * 24 * 60 * 60;
      utimesSync(cachePath, eightDaysAgo, eightDaysAgo);
      save({ key: 2 });
      expect(existsSync(cachePath)).toBe(false);
    });
  });

  describe('safeWriteFileCache', () => {
    it('should write data successfully', () => {
      const cachePath = join(tempDir, 'cache.json');
      const content = JSON.stringify({ foo: 'bar' });

      safeWriteFileCache(cachePath, content);

      expect(readFileSync(cachePath, 'utf-8')).toBe(content);
    });

    it('should create parent directories if they do not exist', () => {
      const cachePath = join(tempDir, 'nested', 'dir', 'cache.json');
      const content = JSON.stringify({ foo: 'bar' });

      safeWriteFileCache(cachePath, content);

      expect(readFileSync(cachePath, 'utf-8')).toBe(content);
    });

    it('should not throw on write failure and attempt to remove existing file', () => {
      const dirAsFile = join(tempDir, 'im-a-dir');
      mkdirSync(dirAsFile);

      expect(() => safeWriteFileCache(dirAsFile, 'data')).not.toThrow();
    });
  });
});
