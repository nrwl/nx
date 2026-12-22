import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginCache, safeWriteFileCache } from './plugin-cache-utils';

describe('plugin-cache-utils', () => {
  let tempDir: string;
  let cachePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'nx-cache-utils-test-'));
    cachePath = join(tempDir, 'plugin-cache.json');
  });

  describe('PluginCache', () => {
    it('should track access in session log on get', () => {
      const cache = new PluginCache<string>(
        cachePath,
        { a: '1', b: '2', c: '3' },
        ['a', 'b', 'c']
      );

      cache.get('a'); // access 'a', moves to end

      const serialized = cache.toSerializable();
      expect(serialized.accessOrder).toEqual(['b', 'c', 'a']);
    });

    it('should track access in session log on set', () => {
      const cache = new PluginCache<string>(cachePath, {}, []);
      cache.set('x', 'hello');
      cache.set('y', 'world');

      const serialized = cache.toSerializable();
      expect(serialized.entries['x']).toBe('hello');
      expect(serialized.entries['y']).toBe('world');
      expect(serialized.accessOrder).toEqual(['x', 'y']);
    });

    it('should move existing key to end on set', () => {
      const cache = new PluginCache<string>(cachePath, { a: '1', b: '2' }, [
        'a',
        'b',
      ]);
      cache.set('a', 'updated'); // re-set 'a', moves to end

      const serialized = cache.toSerializable();
      expect(serialized.accessOrder).toEqual(['b', 'a']);
    });

    it('should NOT track access on has()', () => {
      const cache = new PluginCache<string>(cachePath, { a: '1', b: '2' }, [
        'a',
        'b',
      ]);
      expect(cache.has('a')).toBe(true);
      expect(cache.has('c')).toBe(false);

      // No access tracked, so order should be unchanged
      const serialized = cache.toSerializable();
      expect(serialized.accessOrder).toEqual(['a', 'b']);
    });

    it('should return undefined for missing keys on get', () => {
      const cache = new PluginCache<string>(cachePath, { a: '1' }, ['a']);
      expect(cache.get('missing')).toBeUndefined();

      // Missing key should not appear in session log
      const serialized = cache.toSerializable();
      expect(serialized.accessOrder).toEqual(['a']);
    });

    it('should dedup session log at serialization: access a→b→a expects [b, a]', () => {
      const cache = new PluginCache<string>(
        cachePath,
        { a: '1', b: '2', c: '3' },
        ['a', 'b', 'c']
      );

      cache.get('a');
      cache.get('b');
      cache.get('a'); // duplicate access

      const serialized = cache.toSerializable();
      // c was unaccessed → stays at front
      // b then a based on last access
      expect(serialized.accessOrder).toEqual(['c', 'b', 'a']);
    });

    it('should place new keys (from set) after unaccessed but before accessed', () => {
      const cache = new PluginCache<string>(cachePath, { a: '1' }, ['a']);

      cache.set('new1', 'v1');
      cache.get('a');

      const serialized = cache.toSerializable();
      // 'new1' is a new key not in original accessOrder → placed after unaccessed
      // 'a' was accessed → placed at end
      expect(serialized.accessOrder).toEqual(['new1', 'a']);
    });
  });

  describe('PluginCache constructor reading from disk', () => {
    it('should read current format with entries and accessOrder', () => {
      writeFileSync(
        cachePath,
        JSON.stringify({
          entries: { a: '1', b: '2' },
          accessOrder: ['b', 'a'],
        })
      );

      const cache = new PluginCache<string>(cachePath);
      expect(cache.get('a')).toBe('1');
      expect(cache.toSerializable().accessOrder).toContain('a');
      expect(cache.toSerializable().accessOrder).toContain('b');
    });

    it('should return empty cache for unrecognized format', () => {
      writeFileSync(cachePath, JSON.stringify({ a: '1', b: '2' }));

      const cache = new PluginCache<string>(cachePath);
      expect(cache.has('a')).toBe(false);
    });

    it('should return empty cache if file does not exist', () => {
      const cache = new PluginCache<string>(join(tempDir, 'nope.json'));
      expect(cache.has('anything')).toBe(false);
    });

    it('should return empty cache if file is corrupted', () => {
      writeFileSync(cachePath, 'not json!!!');

      const cache = new PluginCache<string>(cachePath);
      expect(cache.has('anything')).toBe(false);
    });

    it('should not read from disk when entries are provided', () => {
      writeFileSync(
        cachePath,
        JSON.stringify({
          entries: { stale: 'on-disk' },
          accessOrder: ['stale'],
        })
      );

      const cache = new PluginCache<string>(cachePath, { fresh: 'in-memory' }, [
        'fresh',
      ]);
      expect(cache.has('stale')).toBe(false);
      expect(cache.get('fresh')).toBe('in-memory');
    });
  });

  describe('writeToDisk', () => {
    it('should write cache with entries and accessOrder', () => {
      const cache = new PluginCache<string>(cachePath, { a: '1' }, ['a']);

      cache.writeToDisk();

      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(written.entries).toEqual({ a: '1' });
      expect(written.accessOrder).toEqual(['a']);
    });

    it('should write to the path passed at construction', () => {
      const cache = new PluginCache<string>(cachePath);
      cache.set('a', '1');

      cache.writeToDisk();

      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(written.entries).toEqual({ a: '1' });
      expect(written.accessOrder).toEqual(['a']);
    });

    it('should evict oldest 50% when RangeError and retry', () => {
      const entries: Record<string, any> = {};
      const accessOrder: string[] = [];
      for (let i = 0; i < 10; i++) {
        entries[`key${i}`] = `value${i}`;
        accessOrder.push(`key${i}`);
      }
      // Value whose toJSON throws RangeError to simulate "string too large"
      entries['key0'] = {
        toJSON() {
          throw new RangeError('Invalid string length');
        },
      };

      const cache = new PluginCache(cachePath, entries, accessOrder);
      cache.writeToDisk();

      // key0-key4 evicted (front of queue), key5-key9 remain
      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(Object.keys(written.entries).length).toBe(5);
      expect(written.entries['key5']).toBe('value5');
      expect(written.entries['key9']).toBe('value9');
      expect(written.entries['key0']).toBeUndefined();
      expect(written.accessOrder).toEqual([
        'key5',
        'key6',
        'key7',
        'key8',
        'key9',
      ]);
    });

    it('should write empty cache when circular ref (TypeError) is encountered', () => {
      const circular: any = { self: null };
      circular.self = circular;

      const cache = new PluginCache(cachePath, { a: circular }, ['a']);
      cache.writeToDisk();

      // Circular refs are a hard error — skips eviction, writes empty cache
      expect(existsSync(cachePath)).toBe(true);
      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(written.entries).toEqual({});
      expect(written.accessOrder).toEqual([]);
    });

    it('should write empty cache when RangeError persists after eviction', () => {
      const entries: Record<string, any> = {};
      const accessOrder: string[] = [];
      for (let i = 0; i < 4; i++) {
        entries[`key${i}`] = {
          toJSON() {
            throw new RangeError('Invalid string length');
          },
        };
        accessOrder.push(`key${i}`);
      }

      const cache = new PluginCache(cachePath, entries, accessOrder);
      cache.writeToDisk();

      // Should write an empty cache (not delete the file)
      expect(existsSync(cachePath)).toBe(true);
      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(written.entries).toEqual({});
      expect(written.accessOrder).toEqual([]);
    });

    it('should evict based on LRU order when accessed keys exist', () => {
      const entries: Record<string, any> = {};
      const accessOrder: string[] = [];
      for (let i = 0; i < 10; i++) {
        entries[`key${i}`] = `value${i}`;
        accessOrder.push(`key${i}`);
      }
      // Put a RangeError-throwing value in key5 (survives eviction position)
      // to verify eviction is based on access order
      entries['key5'] = {
        toJSON() {
          throw new RangeError('Invalid string length');
        },
      };

      const cache = new PluginCache(cachePath, entries, accessOrder);

      // Access key0 to move it to the end (most recently used)
      cache.get('key0');

      cache.writeToDisk();

      // After access, order is: [key1..key9, key0]
      // Evict first 5: [key1, key2, key3, key4, key5]
      // Remaining: [key6, key7, key8, key9, key0]
      // key5 (with RangeError) was evicted, so serialization succeeds
      const written = JSON.parse(readFileSync(cachePath, 'utf-8'));
      expect(written.entries['key0']).toBe('value0');
      expect(written.entries['key5']).toBeUndefined();
      expect(written.accessOrder).toEqual([
        'key6',
        'key7',
        'key8',
        'key9',
        'key0',
      ]);
    });
  });

  describe('entry limit', () => {
    function seed(count: number) {
      const keys = Array.from({ length: count }, (_, i) => `key${i}`);
      writeFileSync(
        cachePath,
        JSON.stringify({
          entries: Object.fromEntries(keys.map((key) => [key, key])),
          accessOrder: keys,
        })
      );
      return keys;
    }
    const read = () => JSON.parse(readFileSync(cachePath, 'utf-8'));

    it('should drop the least recently used entries above 20', () => {
      const keys = seed(25);
      const cache = new PluginCache<string>(cachePath);
      cache.get('key0');
      cache.set('new', 'new');
      cache.writeToDisk();

      const expected = [...keys.slice(7), 'key0', 'new'];
      expect(read().accessOrder).toEqual(expected);
      expect(Object.keys(read().entries).sort()).toEqual(expected.sort());
    });

    it('should trim an oversized cache even when no entry was used', () => {
      const keys = seed(25);
      new PluginCache<string>(cachePath).writeToDisk();

      expect(read().accessOrder).toEqual(keys.slice(5));
    });

    it('should keep every entry that was used, even above 20', () => {
      const keys = seed(40);
      const cache = new PluginCache<string>(cachePath);
      const used = keys.slice(0, 30);
      used.forEach((key) => cache.get(key));
      cache.writeToDisk();

      expect(read().accessOrder).toEqual(used);
    });
  });

  describe('skipping unchanged writes', () => {
    const content = JSON.stringify(
      { entries: { a: '1', b: '2' }, accessOrder: ['a', 'b'] },
      null,
      2
    );
    const read = () => readFileSync(cachePath, 'utf-8');

    beforeEach(() => writeFileSync(cachePath, content));

    it.each([[['b']], [['a', 'b']]])(
      'should not write when reading %j leaves the order unchanged',
      (keys) => {
        const cache = new PluginCache<string>(cachePath);
        keys.forEach((key) => cache.get(key));
        cache.writeToDisk();

        expect(read()).toBe(content);
      }
    );

    it('should write when the access order changed', () => {
      const cache = new PluginCache<string>(cachePath);
      cache.get('a');
      cache.writeToDisk();

      expect(JSON.parse(read()).accessOrder).toEqual(['b', 'a']);
    });

    it('should write when an existing entry is replaced in place', () => {
      const cache = new PluginCache<string>(cachePath);
      cache.set('b', 'updated');
      cache.writeToDisk();

      expect(JSON.parse(read()).entries.b).toBe('updated');
    });

    it('should replace a corrupted file', () => {
      writeFileSync(cachePath, 'not json');
      new PluginCache<string>(cachePath).writeToDisk();

      expect(JSON.parse(read())).toEqual({ entries: {}, accessOrder: [] });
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
