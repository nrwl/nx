import {
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const dataDirectory = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'nx-deps-cache-write-'));
  process.env.NX_WORKSPACE_DATA_DIRECTORY = dir;
  return dir;
});

import {
  FileMapCache,
  readFileMapCache,
  readProjectGraphCache,
  writeCache,
} from './nx-deps-cache';

describe('writing the file map', () => {
  const fileMap = join(dataDirectory, 'file-map.json');
  const graph = { nodes: {}, dependencies: {} };
  const cache = (version: string) => ({ version }) as FileMapCache;
  const write = (value: FileMapCache, computedAt = 1) =>
    writeCache(value, graph, {}, [], computedAt);
  const written = () => JSON.parse(readFileSync(fileMap, 'utf8')).version;
  /** Changes the content without this process or the mtime showing it. */
  const mark = () => {
    const { atimeMs, mtimeMs } = statSync(fileMap);
    writeFileSync(fileMap, '{"version":"marked"}');
    utimesSync(fileMap, atimeMs / 1000, mtimeMs / 1000);
    return statSync(fileMap).mtimeMs === mtimeMs;
  };

  afterAll(() => {
    rmSync(dataDirectory, { recursive: true, force: true });
    delete process.env.NX_WORKSPACE_DATA_DIRECTORY;
  });

  it('should leave the one it read alone, but still write the graph', () => {
    writeFileSync(fileMap, '{"version":"read"}');
    utimesSync(fileMap, 1000, 1000);
    const read = readFileMapCache()!;
    expect(mark()).toBe(true);

    write(read, 5);

    expect(written()).toBe('marked');
    expect(readProjectGraphCache()!.computedAt).toBe(5);
  });

  it('should write another one', () => {
    writeFileSync(fileMap, '{"version":"read"}');
    readFileMapCache();
    write(cache('new'));
    expect(written()).toBe('new');
  });

  it('should write it again once another process replaced or removed it', () => {
    const value = cache('mine');
    write(value);
    writeFileSync(fileMap, '{"version":"theirs"}');
    utimesSync(fileMap, 2000, 2000);
    write(value);
    expect(written()).toBe('mine');

    rmSync(fileMap);
    write(value);
    expect(written()).toBe('mine');
  });
});
