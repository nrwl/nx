import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PluginCache } from '@nx/devkit/internal';
import {
  ANALYZER_CANCELLED_MESSAGE,
  analyzeProjects,
  cancelPendingAnalysis,
  clearCache,
  getAnalysisTimeoutMs,
  isAnalysisSuccessResult,
  readCachedAnalysisResult,
} from './analyzer-client';

vi.mock('node:fs', async () => ({
  ...(await vi.importActual<any>('node:fs')),
  existsSync: vi.fn(() => true),
}));

const mocks = {
  hashWithWorkspaceContext: vi.fn(async () => 'files-hash'),
  globWithWorkspaceContext: vi.fn(async () => ['app/a.json']),
  hashFile: vi.fn(() => 'analyzer-hash'),
  safeSpawn: vi.fn(),
  killChildOnHostExit: vi.fn(),
  killProcessTreeGraceful: vi.fn(() => Promise.resolve()),
  pluginCacheGet: vi.fn(() => undefined),
};

vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  isCI: () => false,
  hashWithWorkspaceContext: (...args: unknown[]) =>
    mocks.hashWithWorkspaceContext(...args),
  hashObject: (value: unknown) => JSON.stringify(value),
  globWithWorkspaceContext: (...args: unknown[]) =>
    mocks.globWithWorkspaceContext(...args),
  hashFile: (...args: unknown[]) => mocks.hashFile(...args),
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
    mocks.hashWithWorkspaceContext.mockImplementation(async () => 'files-hash');
    mocks.globWithWorkspaceContext.mockResolvedValue(['app/a.json']);
    mocks.hashFile.mockReturnValue('analyzer-hash');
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

  it.each(['options', 'item inventory', 'analyzer binary'])(
    'does not reuse inference after %s changes',
    async (change) => {
      const first = fakeChild();
      const second = fakeChild();
      mocks.safeSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
      const initial = analyzeProjects(['a/a.csproj'], {
        tfmVariants: true,
        ridVariants: true,
      });
      await new Promise(setImmediate);
      first.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      first.emit('close', 0);
      await initial;
      if (change === 'item inventory')
        mocks.globWithWorkspaceContext.mockResolvedValue([
          'app/a.json',
          'app/extra.enabled',
        ]);
      if (change === 'analyzer binary')
        mocks.hashFile.mockReturnValue('updated-analyzer-hash');
      const next = analyzeProjects(['a/a.csproj'], {
        tfmVariants: true,
        ridVariants: change !== 'options',
      });
      await new Promise(setImmediate);
      expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
      second.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      second.emit('close', 0);
      await next;
    }
  );

  it('keys the analysis on non-source paths under the analyzed project directories', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);
    mocks.globWithWorkspaceContext.mockResolvedValue([
      'apps/a/appsettings.json',
      'apps/a/Program.cs',
    ]);

    const promise = analyzeProjects(
      [
        'apps/a/a.csproj',
        'apps/a/b.csproj',
        'apps/b/Directory.Build.props',
        'root.csproj',
      ],
      {
        tfmVariants: true,
      }
    );
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await promise;

    expect(mocks.globWithWorkspaceContext).toHaveBeenCalledWith(
      expect.anything(),
      ['apps/a/**/*', '**/*']
    );
    const key = mocks.pluginCacheGet.mock.calls[0][0];
    expect(key).toContain('apps/a/appsettings.json');
    expect(key).not.toContain('Program.cs');
  });

  it('inventories a project directory with glob characters literally', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(['apps/[legacy]/a.csproj'], {
      tfmVariants: true,
    });
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await promise;

    expect(mocks.globWithWorkspaceContext).toHaveBeenCalledWith(
      expect.anything(),
      ['apps/\\[legacy\\]/**/*']
    );
  });

  it('does not widen the inventory for configuration files at the root', async () => {
    const child = fakeChild();
    mocks.safeSpawn.mockReturnValue(child);

    const promise = analyzeProjects(
      [
        '.editorconfig',
        'global.json',
        'Directory.Build.props',
        'apps/a/a.csproj',
      ],
      { tfmVariants: true }
    );
    await new Promise(setImmediate);
    child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
    child.emit('close', 0);
    await promise;

    expect(mocks.globWithWorkspaceContext).toHaveBeenCalledWith(
      expect.anything(),
      ['apps/a/**/*']
    );
  });

  describe('source path changes', () => {
    const variantTarget = (metadata: object, inputs: unknown[]) => ({
      command: 'dotnet build',
      inputs,
      metadata,
    });
    const analysis = {
      nodesByFile: {
        'app/app.csproj': {
          root: 'app',
          targets: {
            build: { command: 'dotnet build', inputs: ['production'] },
            'build:net8.0': variantTarget({ targetFramework: 'net8.0' }, [
              'production',
              '^production',
              '!{projectRoot}/Old.cs',
              '{workspaceRoot}/Directory.Build.props',
            ]),
            'build:net8.0:linux-x64': variantTarget(
              { targetFramework: 'net8.0', runtimeIdentifier: 'linux-x64' },
              ['production', '^production', { env: 'NUGET_PACKAGES' }]
            ),
          },
        },
        'lib/lib.csproj': {
          root: 'lib',
          targets: {
            'build:net8.0': variantTarget({ targetFramework: 'net8.0' }, [
              'production',
              '^production',
              '!{projectRoot}/Lib.cs',
            ]),
          },
        },
      },
      referencesByRoot: {},
      variantFingerprints: {
        'app/app.csproj': { 'net8.0': 'f1', 'net8.0|linux-x64': 'r1' },
        'lib/lib.csproj': { 'net8.0': 'l1' },
      },
    };
    const files = ['app/app.csproj', 'lib/lib.csproj'];
    const refresh = (fingerprints: Record<string, string>) =>
      JSON.stringify({
        exclusions: {
          'app/app.csproj': {
            'net8.0': [],
            'net8.0|linux-x64': ['!{projectRoot}/Rid.cs'],
          },
        },
        fingerprints: { 'app/app.csproj': fingerprints },
      });

    async function analyzeThenAddSource(refresh: (child: any) => void) {
      const first = fakeChild();
      const second = fakeChild();
      mocks.safeSpawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
      mocks.globWithWorkspaceContext.mockResolvedValue([
        'app/Old.cs',
        'lib/Lib.cs',
      ]);
      const initial = analyzeProjects(files, { tfmVariants: true });
      await new Promise(setImmediate);
      first.stdout.emit('data', JSON.stringify(analysis));
      first.emit('close', 0);
      await initial;

      mocks.globWithWorkspaceContext.mockResolvedValue([
        'app/Feature.cs',
        'app/Old.cs',
        'lib/Lib.cs',
      ]);
      const next = analyzeProjects(files, { tfmVariants: true });
      await new Promise(setImmediate);
      refresh(second);
      return { second, next };
    }

    it('re-evaluates only the exclusions of the project whose source paths changed', async () => {
      const { second, next } = await analyzeThenAddSource((child) => {
        child.stdout.emit(
          'data',
          refresh({ 'net8.0': 'f1', 'net8.0|linux-x64': 'r1' })
        );
        child.emit('close', 0);
      });
      const result = await next;

      expect(mocks.safeSpawn).toHaveBeenCalledTimes(2);
      expect(mocks.safeSpawn.mock.calls[1][1]).toContain('--exclusions');
      expect(JSON.parse(second.stdin.end.mock.calls[0][0])).toEqual([
        {
          projectFile: 'app/app.csproj',
          runtimes: { 'net8.0': ['linux-x64'] },
        },
      ]);
      if (!isAnalysisSuccessResult(result)) throw result.error;
      const targets = result.nodesByFile['app/app.csproj'].targets!;
      expect(targets['build:net8.0'].inputs).toEqual([
        'production',
        '^production',
        '{workspaceRoot}/Directory.Build.props',
      ]);
      expect(targets['build:net8.0:linux-x64'].inputs).toEqual([
        'production',
        '^production',
        '!{projectRoot}/Rid.cs',
        { env: 'NUGET_PACKAGES' },
      ]);
      expect(targets.build.inputs).toEqual(['production']);
      expect(result.nodesByFile['lib/lib.csproj']).toEqual(
        analysis.nodesByFile['lib/lib.csproj']
      );
    });

    it.each([
      ['a changed fingerprint', { 'net8.0': 'f2', 'net8.0|linux-x64': 'r1' }],
      [
        'an added framework',
        { 'net8.0': 'f1', 'net8.0|linux-x64': 'r1', 'net9.0': 'n1' },
      ],
    ])(
      're-runs the whole analysis when the refresh finds %s',
      async (_, fingerprints) => {
        const third = fakeChild();
        const { next } = await analyzeThenAddSource((child) => {
          mocks.safeSpawn.mockReturnValueOnce(third);
          child.stdout.emit('data', refresh(fingerprints));
          child.emit('close', 0);
        });
        await new Promise(setImmediate);
        third.stdout.emit('data', JSON.stringify(analysis));
        third.emit('close', 0);
        await next;

        expect(mocks.safeSpawn).toHaveBeenCalledTimes(3);
        expect(mocks.safeSpawn.mock.calls[2][1]).not.toContain('--exclusions');
      }
    );

    it('re-runs the whole analysis when the refresh fails', async () => {
      const third = fakeChild();
      const { next } = await analyzeThenAddSource((child) => {
        mocks.safeSpawn.mockReturnValueOnce(third);
        child.emit('close', 1);
      });
      await new Promise(setImmediate);
      third.stdout.emit('data', JSON.stringify(analysis));
      third.emit('close', 0);
      await next;

      expect(mocks.safeSpawn).toHaveBeenCalledTimes(3);
      expect(mocks.safeSpawn.mock.calls[2][1]).not.toContain('--exclusions');
    });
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
    const hashFileList = async (_root: string, files: string[]) =>
      files.join('|');

    it('should reuse a cached result whose evaluation inputs are unchanged', async () => {
      mocks.hashWithWorkspaceContext.mockImplementation(hashFileList);
      const result = {
        nodesByFile: {},
        referencesByRoot: {},
        evaluationInputs: ['build/Common.Build.props'],
      };
      mocks.pluginCacheGet.mockReturnValue({
        result,
        inputsHash: 'build/Common.Build.props',
        sourcesByProject: { 'a/a.csproj': '[]' },
      });

      await expect(analyzeProjects(['a/a.csproj'])).resolves.toEqual(result);
      expect(mocks.safeSpawn).not.toHaveBeenCalled();
    });

    it('re-runs a cached result that predates the per-project source hashes', async () => {
      mocks.hashWithWorkspaceContext.mockImplementation(hashFileList);
      mocks.pluginCacheGet.mockReturnValue({
        result: {
          nodesByFile: {},
          referencesByRoot: {},
          evaluationInputs: ['build/Common.Build.props'],
        },
        inputsHash: 'build/Common.Build.props',
      });
      const child = fakeChild();
      mocks.safeSpawn.mockReturnValue(child);

      const promise = analyzeProjects(['a/a.csproj']);
      await new Promise(setImmediate);
      child.stdout.emit('data', '{"nodesByFile":{},"referencesByRoot":{}}');
      child.emit('close', 0);
      await promise;

      expect(mocks.safeSpawn).toHaveBeenCalledTimes(1);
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
      mocks.hashWithWorkspaceContext.mockImplementation(hashFileList);
      mocks.pluginCacheGet.mockReturnValue({
        result: {
          nodesByFile: {},
          referencesByRoot: {},
          evaluationInputs: ['build/Common.Build.props'],
        },
        inputsHash: 'stale',
        sourcesByProject: { 'a/a.csproj': '[]' },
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
