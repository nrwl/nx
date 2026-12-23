import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRACE_LOG_HEADER, traced } from './traced-call';

describe('traced', () => {
  let dir: string;
  let log: string;
  const saved = {
    out: process.env.FSTRACE_OUT,
    caches: process.env.NX_CACHE_PROJECT_GRAPH,
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'traced-call-'));
    log = join(dir, 'worker.log');
    writeFileSync(log, TRACE_LOG_HEADER);
    process.env.FSTRACE_OUT = log;
    delete process.env.NX_CACHE_PROJECT_GRAPH;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of [
      ['FSTRACE_OUT', saved.out],
      ['NX_CACHE_PROJECT_GRAPH', saved.caches],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('should mark the call and report what it read', async () => {
    const { result, envReads } = await traced('t1', true, undefined, () => {
      expect(process.env.NX_CACHE_PROJECT_GRAPH).toBe('false');
      return 'nodes';
    });

    expect(result).toBe('nodes');
    expect(envReads).toBeDefined();
    expect(readFileSync(log, 'utf8').slice(TRACE_LOG_HEADER.length)).toBe(
      '!begin t1\n!end t1\n'
    );
    expect(process.env.NX_CACHE_PROJECT_GRAPH).toBeUndefined();
  });

  it('should count each call in the header before running it', async () => {
    const headers: string[] = [];
    const header = () =>
      readFileSync(log, 'utf8').slice(0, TRACE_LOG_HEADER.length);
    for (const id of ['t1', 't2']) {
      await traced(id, false, undefined, () => void headers.push(header()));
    }

    expect(headers[0]).toMatch(/^!calls: \d{8}\n$/);
    expect(headers[0]).not.toBe(TRACE_LOG_HEADER);
    expect(headers[1]).not.toBe(headers[0]);
    expect(header()).toBe(headers[1]);
  });

  it('should still run the hook when the begin marker cannot be written', async () => {
    process.env.FSTRACE_OUT = dir;

    const { result, envReads } = await traced(
      't1',
      true,
      undefined,
      () => 'nodes'
    );

    expect(result).toBe('nodes');
    expect(envReads).toBeUndefined();
    expect(process.env.NX_CACHE_PROJECT_GRAPH).toBeUndefined();
  });

  it('should keep the result when the end marker cannot be written', async () => {
    const { result, envReads } = await traced('t1', true, undefined, () => {
      process.env.FSTRACE_OUT = dir;
      return 'nodes';
    });

    expect(result).toBe('nodes');
    expect(envReads).toBeUndefined();
    expect(process.env.NX_CACHE_PROJECT_GRAPH).toBeUndefined();
  });

  it("should rethrow the hook's error when the end marker cannot be written", async () => {
    await expect(
      traced('t1', true, undefined, () => {
        process.env.FSTRACE_OUT = dir;
        throw new Error('plugin failed');
      })
    ).rejects.toThrow('plugin failed');
    expect(process.env.NX_CACHE_PROJECT_GRAPH).toBeUndefined();
  });
});
