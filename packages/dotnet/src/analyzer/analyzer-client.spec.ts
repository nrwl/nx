import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hashArray, workspaceRoot } from '@nx/devkit';
import { PluginCache } from '@nx/devkit/internal';
import {
  ANALYZER_CANCELLED_MESSAGE,
  analyzeProjects,
  cancelPendingAnalysis,
  clearCache,
  getAnalysisTimeoutMs,
  readCachedAnalysisResult,
} from './analyzer-client';

vi.mock('node:fs', async () => ({
  ...(await vi.importActual<any>('node:fs')),
  existsSync: vi.fn(() => true),
}));

const mocks = {
  hashFile: vi.fn((path: string) => `hash of ${path}`),
  safeSpawn: vi.fn(),
  killChildOnHostExit: vi.fn(),
  killProcessTreeGraceful: vi.fn(() => Promise.resolve()),
  pluginCacheGet: vi.fn(() => undefined),
};

vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  isCI: () => false,
  hashObject: (value: unknown) => JSON.stringify(value),
  hashFile: (path: string) => mocks.hashFile(path),
  workspaceDataDirectory: '/tmp/workspace-data',
  PluginCache: vi.fn(function () {
    return {
      get: mocks.pluginCacheGet,
      set: vi.fn(),
      writeToDisk: vi.fn(),
    };
  }),
  safeSpawn: (...args: unknown[]) => mocks.safeSpawn(...args),
  killChildOnHostExit: (...args: unknown[]) =>
    mocks.killChildOnHostExit(...args),
  killProcessTreeGraceful: (...args: unknown[]) =>
    mocks.killProcessTreeGraceful(...args),
}));

function fakeChild(pid = 123) {
  const child: any = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = vi.fn();
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = vi.fn();
  child.stdin = new EventEmitter();
  child.stdin.end = vi.fn();
  return child;
}

describe('analyzeProjects', () => {
  beforeEach(() => {
    cancelPendingAnalysis();
    clearCache();
    vi.clearAllMocks();
    mocks.hashFile.mockImplementation((path) => `hash of ${path}`);
    mocks.pluginCacheGet.mockReturnValue(undefined);
    vi.mocked(existsSync).mockImplementation(() => true);
    delete process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT;
  });

  it('should stream the options then the file list over stdin and parse stdout', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj', 'b/b.csproj'], {
      buildTargetName: 'build',
    });
    await new Promise(setImmediate);
    child.stdout.emit(
      'data',
      JSON.stringify({
        nodesByFile: { 'a/a.csproj': {} },
        referencesByRoot: {},
      })
    );
    child.emit('close', 0);

    await expect(promise).resolves.toEqual({
      nodesByFile: { 'a/a.csproj': {} },
      referencesByRoot: {},
    });
    expect(child.stdin.end).toHaveBeenCalledWith(
      `${JSON.stringify({
        buildTargetName: 'build',
      })}\na/a.csproj\nb/b.csproj`
    );
    // The options must NOT be in argv: a double quote there is refused by cmd.exe
    // quoting on Windows, which is what `safeSpawn` applies to a bare binary name.
    const [binary, args] = mocks.safeSpawn.mock.calls[0];
    expect(binary).toBe('dotnet');
    expect(args).toHaveLength(2);
    expect(args.some((a: string) => a.includes('"'))).toBe(false);
  });

  it('should record what the analyzer reports and leave it out of the result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'analyzer-client-'));
    const log = join(dir, 'worker.log');
    writeFileSync(log, '');
    process.env.FSTRACE_OUT = log;
    try {
      const child = fakeChild();
      mocks.safeSpawn.mockReturnValue(child);

      const promise = analyzeProjects(['a/a.csproj']);
      await new Promise(setImmediate);
      child.stdout.emit(
        'data',
        JSON.stringify({
          nodesByFile: {},
          referencesByRoot: {},
          reportedInputs: {
            paths: ['/ext/Shared.props'],
            directories: ['/ws/a'],
          },
        })
      );
      child.emit('close', 0);

      await expect(promise).resolves.toEqual({
        nodesByFile: {},
        referencesByRoot: {},
      });
      const [, args, { env }] = mocks.safeSpawn.mock.calls[0];
      expect(args).toContain('--report-inputs');
      expect(env.FSTRACE_OUT).toBe('');
      const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
      expect(lines).toContain(`!probe ${resolve('/ext/Shared.props')}`);
      expect(lines).toContain(`!probe ${join(workspaceRoot, 'a/a.csproj')}`);
      expect(lines).toContain(`!list ${resolve('/ws/a')}`);
      expect(
        lines.filter((l) => l.includes('MsbuildAnalyzer.dll'))
      ).toHaveLength(1);
    } finally {
      delete process.env.FSTRACE_OUT;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should write an empty options line when no options are given', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await promise;

    expect(child.stdin.end).toHaveBeenCalledWith('\na/a.csproj');
  });

  it('reads the persisted cache only after an in-memory miss', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);
    const initial = analyzeProjects(['a/a.csproj'], { tfmVariants: true });
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await initial;
    vi.mocked(PluginCache).mockClear();

    await analyzeProjects(['a/a.csproj'], { tfmVariants: true });

    expect(PluginCache).not.toHaveBeenCalled();
    expect(mocks.safeSpawn).toHaveBeenCalledTimes(1);
  });

  it.each(['options', 'analyzer binary'])(
    'does not reuse inference after %s changes',
    async (change) => {
      const first = fakeChild();
      const second = fakeChild();
      mocks.safeSpawn.mockReturnValue(first);
      const initial = analyzeProjects(['a/a.csproj'], {
        tfmVariants: true,
        ridVariants: true,
      });
      await new Promise(setImmediate);
      first.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      first.emit('close', 0);
      await initial;
      mocks.safeSpawn.mockReturnValue(second);
      if (change === 'analyzer binary')
        mocks.hashFile.mockImplementation((path) =>
          path.endsWith('.dll') ? 'updated' : `hash of ${path}`
        );
      const next = analyzeProjects(['a/a.csproj'], {
        tfmVariants: true,
        ridVariants: change !== 'options',
      });
      await new Promise(setImmediate);
      second.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      second.emit('close', 0);
      await next;
      expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
    }
  );

  it('should rerun the analyzer when a file moves without changing', async () => {
    mocks.hashFile.mockReturnValue('same contents');
    for (const props of ['Directory.Build.props', 'a/Directory.Build.props']) {
      const child = fakeChild();
      mocks.safeSpawn.mockReturnValue(child);
      const analysis = analyzeProjects([props, 'a/a.csproj']);
      await new Promise(setImmediate);
      child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      child.emit('close', 0);
      await analysis;
    }
    expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
  });

  it('should register the analyzer process to be killed on host exit', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await promise;

    expect(mocks.killChildOnHostExit).toHaveBeenCalledWith(child);
  });

  it('should return an error result when the analyzer exits non-zero', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);
    child.stderr.emit('data', 'boom');
    child.emit('close', 1);

    const result = await promise;
    expect('error' in result && result.error.message).toMatch(
      /exited with code 1: boom/
    );
  });

  it('should explain that dotnet is missing when spawning it fails with ENOENT', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);
    child.emit(
      'error',
      Object.assign(new Error('spawn dotnet ENOENT'), { code: 'ENOENT' })
    );

    const result = await promise;
    expect('error' in result && result.error.message).toMatch(
      /The \.NET CLI \(`dotnet`\) was not found/
    );
  });

  it('should explain that dotnet is missing when cmd.exe cannot find it on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const child = fakeChild();
      mocks.safeSpawn.mockReturnValue(child);

      const promise = analyzeProjects(['a/a.csproj']);
      await new Promise(setImmediate);
      child.stderr.emit('data', "'dotnet' is not recognized");
      child.emit('close', 9009);

      const result = await promise;
      expect('error' in result && result.error.message).toMatch(
        /The \.NET CLI \(`dotnet`\) was not found/
      );
    } finally {
      Object.defineProperty(process, 'platform', platform!);
    }
  });

  it('should kill the analyzer and fail with a timeout error when it hangs', async () => {
    vi.useFakeTimers();
    try {
      process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT = '1';
      const child = fakeChild(456);
      mocks.safeSpawn.mockReturnValue(child);

      const promise = analyzeProjects(['a/a.csproj']);
      await vi.advanceTimersByTimeAsync(1000);

      const result = await promise;
      expect('error' in result && result.error.message).toMatch(
        /timed out after 1 second/
      );
      expect(mocks.killProcessTreeGraceful).toHaveBeenCalledWith(456);
    } finally {
      vi.useRealTimers();
    }
  });

  // setTimeout clamps a delay past the 32-bit signed max to 1ms, so an
  // unclamped huge value would abort the analyzer instantly — the opposite of
  // what the timeout error tells the user to do.
  it('should clamp an overflowing NX_DOTNET_PROJECT_GRAPH_TIMEOUT instead of inverting it', () => {
    process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT = '9999999';
    const ms = getAnalysisTimeoutMs();
    expect(ms).toBe(2 ** 31 - 1);
    expect(ms).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(ms).toBeGreaterThan(120_000);
  });

  it('should parse malformed analyzer output into an attributable error', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);
    child.stdout.emit('data', 'not json at all');
    child.emit('close', 0);

    const result = await promise;
    expect('error' in result && result.error.message).toMatch(
      /Failed to parse msbuild-analyzer output/
    );
  });

  // A superseded run must not poison the cache: createDependencies reads that
  // cache, so a stored sentinel would surface as a user-facing failure later.
  it('should not cache a cancelled run', async () => {
    const first = fakeChild(1);
    const second = fakeChild(2);
    mocks.safeSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const firstRun = analyzeProjects(['a/a.csproj']);
    await new Promise(setImmediate);

    // A newer analysis supersedes the first one.
    const secondRun = analyzeProjects(['a/a.csproj', 'b/b.csproj']);
    await new Promise(setImmediate);

    const firstResult = await firstRun;
    expect('error' in firstResult && firstResult.error.message).toBe(
      ANALYZER_CANCELLED_MESSAGE
    );

    // Assert BEFORE the second run settles: once it succeeds it overwrites the
    // cache, which would mask a cached sentinel and make this test vacuous.
    expect(() => readCachedAnalysisResult()).toThrow(/cache is empty/);

    second.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    second.emit('close', 0);
    await secondRun;

    expect(readCachedAnalysisResult()).toEqual({
      nodesByFile: {},
      referencesByRoot: {},
    });
  });

  it('should read the timeout from NX_DOTNET_PROJECT_GRAPH_TIMEOUT in seconds', () => {
    expect(getAnalysisTimeoutMs()).toBe(120_000);
    process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT = 'Infinity';
    expect(getAnalysisTimeoutMs()).toBe(2 ** 31 - 1);

    process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT = '30';
    expect(getAnalysisTimeoutMs()).toBe(30_000);
    process.env.NX_DOTNET_PROJECT_GRAPH_TIMEOUT = 'nope';
    expect(getAnalysisTimeoutMs()).toBe(120_000);
  });

  describe('evaluation inputs', () => {
    it('should reuse a cached result whose evaluation inputs are unchanged', async () => {
      const result = {
        nodesByFile: {},
        referencesByRoot: {},
        evaluationInputs: ['build/Common.Build.props'],
      };
      mocks.pluginCacheGet.mockReturnValue({
        result,
        inputsHash: hashArray([
          'build/Common.Build.props',
          `hash of ${join(workspaceRoot, 'build/Common.Build.props')}`,
        ]),
      });

      await expect(analyzeProjects(['a/a.csproj'])).resolves.toEqual(result);
      expect(mocks.safeSpawn).not.toHaveBeenCalled();
    });

    describe('restore markers', () => {
      const assets = '/ws/a/obj/project.assets.json';
      let restoredOnDisk: boolean;
      const analysis = (restoredWhenEvaluated: boolean) => ({
        nodesByFile: {},
        referencesByRoot: {},
        evaluationInputs: ['a/a.csproj'],
        restoreMarkers: [{ path: assets, restored: restoredWhenEvaluated }],
      });
      const runAnalyzer = async (
        output: object,
        beforeExit: () => void = () => {}
      ) => {
        const child = fakeChild();
        mocks.safeSpawn.mockReturnValue(child);
        const promise = analyzeProjects(['a/a.csproj']);
        await new Promise(setImmediate);
        child.stdout.emit('data', JSON.stringify(output));
        beforeExit();
        child.emit('close', 0);
        return promise;
      };

      beforeEach(() => {
        restoredOnDisk = false;
        vi.mocked(existsSync).mockImplementation(
          (path) => path !== assets || restoredOnDisk
        );
      });

      it('should rerun the analyzer once a project it analyzed unrestored is restored', async () => {
        await runAnalyzer(analysis(false));
        await analyzeProjects(['a/a.csproj']);
        expect(mocks.safeSpawn).toHaveBeenCalledTimes(1);

        restoredOnDisk = true;
        await runAnalyzer(analysis(true));
        await analyzeProjects(['a/a.csproj']);
        expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
      });

      it('should rerun the analyzer when restore finished after the project was evaluated', async () => {
        await runAnalyzer(analysis(false), () => {
          restoredOnDisk = true;
        });

        await runAnalyzer(analysis(true));
        expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
      });
    });

    it('should rerun the analyzer when an evaluation input changed', async () => {
      // The glob-matched files are unchanged, so the files hash still hits;
      // only a file MSBuild imported (outside the glob) differs.
      mocks.pluginCacheGet.mockReturnValue({
        result: {
          nodesByFile: {},
          referencesByRoot: {},
          evaluationInputs: ['build/Common.Build.props'],
        },
        inputsHash: 'stale',
      });
      const child = fakeChild();
      mocks.safeSpawn.mockReturnValue(child);

      const promise = analyzeProjects(['a/a.csproj']);
      await new Promise(setImmediate);
      child.stdout.emit(
        'data',
        JSON.stringify({
          nodesByFile: {},
          referencesByRoot: {},
          evaluationInputs: ['build/Other.props'],
        })
      );
      child.emit('close', 0);

      await expect(promise).resolves.toEqual({
        nodesByFile: {},
        referencesByRoot: {},
        evaluationInputs: ['build/Other.props'],
      });
      expect(mocks.safeSpawn).toHaveBeenCalledTimes(1);
    });
  });
});
