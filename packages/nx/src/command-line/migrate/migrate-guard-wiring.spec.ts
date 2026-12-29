// Wiring tests for the three version-skew-guard call sites in migrate.ts;
// the guards' own behavior lives in version-skew-guard.spec.ts. Kept in its
// own file so the module mocks below don't leak into the other migrate
// specs.

const mockResolveRunTarget = vi.fn();
const mockAssertWorkspaceNx = vi.fn();
vi.mock('./version-skew-guard', async () => ({
  ...(await vi.importActual('./version-skew-guard')),
  resolveNewMigrateFlagsRunTarget: (...args: unknown[]) =>
    mockResolveRunTarget(...args),
  assertWorkspaceNxSupportsNewMigrateFlags: (...args: unknown[]) =>
    mockAssertWorkspaceNx(...args),
}));

const mockResolveVersionWithProvenance = vi.fn();
vi.mock('../../utils/provenance', async () => ({
  ...(await vi.importActual('../../utils/provenance')),
  resolveVersionWithProvenance: (...args: unknown[]) =>
    mockResolveVersionWithProvenance(...args),
}));

// Both spawn helpers are mocked: the hand-off calls runNxArgvSync, and
// connect-to-nx-cloud, which migrate.ts imports, calls runNxSync.
const mockRunNxSync = vi.fn();
const mockRunNxArgvSync = vi.fn();
vi.mock('../../utils/child-process', async () => ({
  ...(await vi.importActual('../../utils/child-process')),
  runNxSync: (...args: unknown[]) => mockRunNxSync(...args),
  runNxArgvSync: (...args: unknown[]) => mockRunNxArgvSync(...args),
}));

// The temp-CLI hand-off installs nx for real; stubbing the dir it installs
// into and the commands it runs lets a test shape that installation.
const mockCreateTempInstallDirectory = vi.fn();
vi.mock('../../utils/package-manager', async () => ({
  ...(await vi.importActual('../../utils/package-manager')),
  createTempInstallDirectory: () => mockCreateTempInstallDirectory(),
}));

const mockExecSync = vi.fn();
vi.mock('child_process', async () => ({
  ...require('child_process'),
  execSync: (...args: unknown[]) => mockExecSync(...args),
}));

const mockRunInstall = vi.fn();
vi.mock('./execute-migration', async () => ({
  ...(await vi.importActual('./execute-migration')),
  runInstall: (...args: unknown[]) => mockRunInstall(...args),
}));

const mockResolvePackageVersion = vi.fn();
vi.mock('./resolve-package-version', async () => ({
  ...(await vi.importActual('./resolve-package-version')),
  resolvePackageVersionRespectingMinReleaseAge: (...args: unknown[]) =>
    mockResolvePackageVersion(...args),
}));

// migrate.ts lazy-requires ./run (CJS channel), which vi.mock cannot
// intercept; replace the module in the require channel instead.
import { mockCjsModule } from '../../internal-testing-utils/cjs-mock';
const mockRunSingleMigrationWorker = vi.fn();
const mockHoldRunToContinue = vi.fn();
const mockReleaseRunToHandOff = vi.fn();
mockCjsModule(import.meta.url, './run', {
  runSingleMigrationWorker: (...args: unknown[]) =>
    mockRunSingleMigrationWorker(...args),
  runOrchestratorInit: vi.fn(),
  runOrchestratorReconcile: vi.fn(),
  holdRunToContinue: (...args: unknown[]) => mockHoldRunToContinue(...args),
  activeRunToReplace: vi.fn(),
  checkRunsForSingleMigration: vi.fn(),
  releaseRunToHandOff: (...args: unknown[]) => mockReleaseRunToHandOff(...args),
});

vi.mock('../../daemon/client', () => ({
  daemonClient: {
    stop: vi.fn().mockResolvedValue(undefined),
    enabled: () => false,
    reset: vi.fn(),
  },
}));

vi.mock('../../config/configuration', async () => ({
  ...(await vi.importActual('../../config/configuration')),
  readNxJson: () => ({}),
}));

// A person's continue or start-fresh: the flag refusal must not depend on
// whether the test process runs inside an agent or in CI.
vi.mock('./agentic/inception', async () => ({
  ...(await vi.importActual('./agentic/inception')),
  isInsideAgent: () => false,
}));

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { output } from '../../utils/output';
import { setWorkspaceRoot, workspaceRoot } from '../../utils/workspace-root';
import { migrate, runMigration } from './migrate';

// Snapshot at module load: the import is a live binding, so reading it in
// afterEach would restore the value the test just set.
const originalWorkspaceRoot = workspaceRoot;

const ROOT = '/virtual-root';

// The nx package this spec's migrate.ts runs from.
const nxPackageDir = realpathSync(join(__dirname, '..', '..', '..'));

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('migrate() version-skew-guard wiring (temp-installation hand-off)', () => {
  const originalArgv = process.argv;
  const originalSkipInstall = process.env.NX_MIGRATE_SKIP_INSTALL;
  const originalUseLocal = process.env.NX_USE_LOCAL;
  const originalMigrateUseLocal = process.env.NX_MIGRATE_USE_LOCAL;

  beforeEach(() => {
    mockAssertWorkspaceNx.mockReset().mockReturnValue(undefined);
    mockRunNxArgvSync.mockReset();
    mockRunSingleMigrationWorker.mockReset();
    mockRunInstall.mockReset().mockResolvedValue(undefined);
    mockHoldRunToContinue.mockReset();
    mockReleaseRunToHandOff.mockReset();
    delete process.env.NX_MIGRATE_SKIP_INSTALL;
    delete process.env.NX_USE_LOCAL;
    delete process.env.NX_MIGRATE_USE_LOCAL;
    vi.spyOn(output, 'log').mockImplementation(() => {});
    vi.spyOn(output, 'warn').mockImplementation(() => {});
    vi.spyOn(output, 'error').mockImplementation(() => {});
    // Force both wrapper functions into the temp-installation branch:
    // __dirname (under the repo) must not sit inside workspaceRoot.
    setWorkspaceRoot('/__guard-wiring-spec-unrelated-root__');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setWorkspaceRoot(originalWorkspaceRoot);
    process.argv = originalArgv;
    restoreEnv('NX_MIGRATE_SKIP_INSTALL', originalSkipInstall);
    restoreEnv('NX_USE_LOCAL', originalUseLocal);
    restoreEnv('NX_MIGRATE_USE_LOCAL', originalMigrateUseLocal);
  });

  describe('runSingleMigrationFromCli', () => {
    it('runs the guard with the raw argv before handing off to the local nx', async () => {
      const argv = ['--run-migration=@nx/js:gen'];
      const exitCode = await migrate(
        ROOT,
        { runMigration: '@nx/js:gen', skipInstall: true },
        argv
      );

      expect(exitCode).toBe(0);
      expect(mockAssertWorkspaceNx).toHaveBeenCalledWith(
        expect.objectContaining({ argv })
      );
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
      expect(mockAssertWorkspaceNx.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunNxArgvSync.mock.invocationCallOrder[0]
      );
    });

    it('pre-installs before the guard so it reads the freshly installed nx, then hands off', async () => {
      const exitCode = await migrate(ROOT, { runMigration: '@nx/js:gen' }, [
        '--run-migration=@nx/js:gen',
      ]);

      expect(exitCode).toBe(0);
      // runInstall's third argument is the rerun command its peer-deps
      // guidance prints.
      expect(mockRunInstall).toHaveBeenCalledWith(
        undefined,
        'pre-migration',
        'nx migrate --run-migration=@nx/js:gen'
      );
      expect(mockRunInstall.mock.invocationCallOrder[0]).toBeLessThan(
        mockAssertWorkspaceNx.mock.invocationCallOrder[0]
      );
      expect(mockAssertWorkspaceNx.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunNxArgvSync.mock.invocationCallOrder[0]
      );
    });

    it('skips the pre-install when recording into a run, which pays for one per dispensed command', async () => {
      const exitCode = await migrate(
        ROOT,
        { runMigration: '@nx/js:gen', runId: 'run-1' },
        ['--run-migration=@nx/js:gen', '--run-id=run-1']
      );

      expect(exitCode).toBe(0);
      expect(mockRunInstall).not.toHaveBeenCalled();
      // The run's own worker still installs what the migration changed; only
      // the wrapper's blanket pre-install is skipped.
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
    });

    it('reads the local nx version from the workspace root, not the invocation directory', async () => {
      const wsRoot = realpathSync(
        mkdtempSync(join(tmpdir(), 'guard-wiring-ws-'))
      );
      mkdirSync(join(wsRoot, 'node_modules', 'nx'), { recursive: true });
      writeFileSync(
        join(wsRoot, 'node_modules', 'nx', 'package.json'),
        JSON.stringify({ name: 'nx', version: '5.5.5' })
      );
      setWorkspaceRoot(wsRoot);

      try {
        await migrate(ROOT, { runMigration: '@nx/js:gen', skipInstall: true }, [
          '--run-migration=@nx/js:gen',
        ]);

        const guardOptions = mockAssertWorkspaceNx.mock.calls[0][0] as {
          readLocalNxVersion: () => string | undefined;
        };
        expect(guardOptions.readLocalNxVersion()).toBe('5.5.5');
      } finally {
        rmSync(wsRoot, { recursive: true, force: true });
      }
    });

    it('never hands off to the local nx when the guard refuses', async () => {
      mockAssertWorkspaceNx.mockImplementation(() => {
        throw new Error('workspace nx too old');
      });

      const exitCode = await migrate(
        ROOT,
        { runMigration: '@nx/js:gen', skipInstall: true },
        ['--run-migration=@nx/js:gen']
      );

      expect(exitCode).toBe(1);
      expect(mockRunNxArgvSync).not.toHaveBeenCalled();
    });

    it('runs in place when the workspace links its nx to this installation outside the root', async () => {
      // pnpm's global virtual store links node_modules/nx outside the root.
      // The hand-off spawns that root copy even when `.nx/installation` holds
      // another nx, so handing off would only respawn this installation.
      const wsRoot = realpathSync(
        mkdtempSync(join(tmpdir(), 'guard-wiring-ws-'))
      );
      const otherNx = realpathSync(
        mkdtempSync(join(tmpdir(), 'guard-wiring-other-nx-'))
      );
      writeFileSync(
        join(otherNx, 'package.json'),
        JSON.stringify({ name: 'nx', version: '0.0.1' })
      );
      mkdirSync(join(wsRoot, 'node_modules'));
      mkdirSync(join(wsRoot, '.nx', 'installation', 'node_modules'), {
        recursive: true,
      });
      symlinkSync(nxPackageDir, join(wsRoot, 'node_modules', 'nx'), 'dir');
      symlinkSync(
        otherNx,
        join(wsRoot, '.nx', 'installation', 'node_modules', 'nx'),
        'dir'
      );
      setWorkspaceRoot(wsRoot);

      try {
        const exitCode = await migrate(
          wsRoot,
          { runMigration: '@nx/js:gen', skipInstall: true },
          ['--run-migration=@nx/js:gen']
        );

        expect(exitCode).toBe(0);
        expect(mockRunNxArgvSync).not.toHaveBeenCalled();
        expect(mockRunSingleMigrationWorker).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(wsRoot, { recursive: true, force: true });
        rmSync(otherNx, { recursive: true, force: true });
      }
    });

    it('hands off when the workspace root is only a string prefix of this installation', async () => {
      setWorkspaceRoot(join(dirname(nxPackageDir), 'n'));

      const exitCode = await migrate(
        ROOT,
        { runMigration: '@nx/js:gen', skipInstall: true },
        ['--run-migration=@nx/js:gen']
      );

      expect(exitCode).toBe(0);
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
      expect(mockRunSingleMigrationWorker).not.toHaveBeenCalled();
    });

    it('runs in place when the wrapper started it without the temp installation', async () => {
      // What the hand-off sets for its child, so a misjudged location cannot
      // hand off again.
      process.env.NX_MIGRATE_USE_LOCAL = 'true';

      const exitCode = await migrate(
        ROOT,
        { runMigration: '@nx/js:gen', skipInstall: true },
        ['--run-migration=@nx/js:gen']
      );

      expect(exitCode).toBe(0);
      expect(mockRunNxArgvSync).not.toHaveBeenCalled();
      expect(mockRunSingleMigrationWorker).toHaveBeenCalledTimes(1);
    });
  });

  describe('runMigrations', () => {
    it('holds the run a continue names through the install, then releases it for the local nx it hands off to', async () => {
      const exitCode = await migrate(
        ROOT,
        {
          runMigrations: 'migrations.json',
          runId: 'run-1',
          agentic: 'claude-code',
        },
        ['--run-migrations', '--agentic=claude-code', '--run-id=run-1']
      );

      expect(exitCode).toBe(0);
      expect(mockHoldRunToContinue).toHaveBeenCalledWith(ROOT, 'run-1');
      expect(mockReleaseRunToHandOff).toHaveBeenCalledWith(ROOT, 'run-1');
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
      // The child's own hold is exclusive: it refuses while this one stands.
      expect(mockHoldRunToContinue.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunInstall.mock.invocationCallOrder[0]
      );
      expect(mockRunInstall.mock.invocationCallOrder[0]).toBeLessThan(
        mockReleaseRunToHandOff.mock.invocationCallOrder[0]
      );
      expect(mockReleaseRunToHandOff.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunNxArgvSync.mock.invocationCallOrder[0]
      );
    });

    it('releases no run for a start-fresh, which holds none', async () => {
      const exitCode = await migrate(
        ROOT,
        { runMigrations: 'migrations.json', runId: 'run-1', startFresh: true },
        ['--run-migrations', '--start-fresh', '--run-id=run-1']
      );

      expect(exitCode).toBe(0);
      expect(mockHoldRunToContinue).not.toHaveBeenCalled();
      expect(mockReleaseRunToHandOff).not.toHaveBeenCalled();
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('runOrchestratorReconcileFromCli', () => {
    it('runs the guard with the raw argv before handing off to the local nx', async () => {
      const argv = ['--run-id=abc123'];
      const exitCode = await migrate(ROOT, { runId: 'abc123' }, argv);

      expect(exitCode).toBe(0);
      expect(mockAssertWorkspaceNx).toHaveBeenCalledWith(
        expect.objectContaining({ argv })
      );
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
      expect(mockAssertWorkspaceNx.mock.invocationCallOrder[0]).toBeLessThan(
        mockRunNxArgvSync.mock.invocationCallOrder[0]
      );
    });

    it('never hands off to the local nx when the guard refuses', async () => {
      mockAssertWorkspaceNx.mockImplementation(() => {
        throw new Error('workspace nx too old');
      });

      const exitCode = await migrate(ROOT, { runId: 'abc123' }, [
        '--run-id=abc123',
      ]);

      expect(exitCode).toBe(1);
      expect(mockRunNxArgvSync).not.toHaveBeenCalled();
    });
  });
});

describe('runMigration() version-skew-guard wiring (temp-CLI install)', () => {
  const originalArgv = process.argv;
  const originalUseLocal = process.env.NX_USE_LOCAL;
  const originalMigrateUseLocal = process.env.NX_MIGRATE_USE_LOCAL;
  const originalCliVersion = process.env.NX_MIGRATE_CLI_VERSION;
  // nxCliPath() appends the temp installation to NODE_PATH.
  const originalNodePath = process.env.NODE_PATH;

  beforeEach(() => {
    mockResolveRunTarget.mockReset().mockResolvedValue('temp-cli');
    mockResolveVersionWithProvenance.mockReset().mockResolvedValue('23.2.0');
    mockResolvePackageVersion.mockReset().mockResolvedValue('23.2.0');
    mockRunNxArgvSync.mockReset();
    mockExecSync.mockReset();
    mockCreateTempInstallDirectory.mockReset();
    vi.spyOn(output, 'log').mockImplementation(() => {});
    vi.spyOn(output, 'warn').mockImplementation(() => {});
    vi.spyOn(output, 'error').mockImplementation(() => {});
    delete process.env.NX_USE_LOCAL;
    delete process.env.NX_MIGRATE_USE_LOCAL;
    delete process.env.NX_MIGRATE_CLI_VERSION;
    process.argv = ['node', 'nx', 'migrate', '--run-migration=@nx/js:gen'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.argv = originalArgv;
    restoreEnv('NX_USE_LOCAL', originalUseLocal);
    restoreEnv('NX_MIGRATE_USE_LOCAL', originalMigrateUseLocal);
    restoreEnv('NX_MIGRATE_CLI_VERSION', originalCliVersion);
    restoreEnv('NODE_PATH', originalNodePath);
  });

  function stubTempCliInstall(bin?: unknown): string {
    const tmpDir = realpathSync(
      mkdtempSync(join(tmpdir(), 'guard-wiring-temp-cli-'))
    );
    mkdirSync(join(tmpDir, 'node_modules', 'nx'), { recursive: true });
    writeFileSync(
      join(tmpDir, 'node_modules', 'nx', 'package.json'),
      JSON.stringify({ name: 'nx', version: '23.2.0', ...(bin ? { bin } : {}) })
    );
    mockCreateTempInstallDirectory.mockReturnValue(tmpDir);
    return tmpDir;
  }

  it('lets yarn create a lockfile for the temp CLI on CI', async () => {
    const tmpDir = stubTempCliInstall({ nx: './bin/nx.js' });

    await runMigration();

    const installs = mockExecSync.mock.calls.filter(
      ([, options]) => options?.cwd === tmpDir && options.env
    );
    expect(installs).toHaveLength(1);
    expect(installs[0][1].env).toMatchObject({
      YARN_ENABLE_SCRIPTS: 'false',
      YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
    });
  });

  it('runs the router with the raw argv before installing the temp CLI', async () => {
    // The first step of the temp-CLI install (nxCliPath), so rejecting it
    // aborts before any real install runs.
    mockResolveVersionWithProvenance.mockRejectedValue(
      new Error('stub: no network in tests')
    );

    const exitCode = await runMigration();

    expect(exitCode).toBe(1);
    expect(mockResolveRunTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: ['--run-migration=@nx/js:gen'],
        cliVersionSpec: 'latest',
        fromEnvOverride: false,
        ownNxVersion: expect.any(String),
      })
    );
    expect(mockResolveVersionWithProvenance).toHaveBeenCalledWith(
      'nx',
      'latest',
      expect.any(String)
    );
    expect(mockResolveRunTarget.mock.invocationCallOrder[0]).toBeLessThan(
      mockResolveVersionWithProvenance.mock.invocationCallOrder[0]
    );

    // The resolver must probe without side effects: a minimum-release-age
    // violation has to reject and route local, not prompt or write pnpm
    // excludes.
    const { resolveVersion } = mockResolveRunTarget.mock.calls[0][0] as {
      resolveVersion: (spec: string) => Promise<string>;
    };
    await expect(resolveVersion('latest')).resolves.toBe('23.2.0');
    expect(mockResolvePackageVersion).toHaveBeenCalledWith('nx', 'latest', {
      applySideEffects: false,
    });
  });

  it('reports a missing private install root instead of falling back to the local nx', async () => {
    mockCreateTempInstallDirectory.mockImplementation(() => {
      throw new Error(
        'Nx cannot install packages because it found no directory closed to other users to install into.\n  ~/.nx/tmp: reason.'
      );
    });

    const exitCode = await runMigration();

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title:
          'Nx cannot install packages because it found no directory closed to other users to install into.',
      })
    );
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockRunNxArgvSync).not.toHaveBeenCalled();
  });

  it('runs the local nx without consulting the router when the argv names an existing run', async () => {
    // The workspace-local nx owns the run state, so a temp installation would
    // only hand back to it after paying for its own install; the dispensed
    // commands rely on this instead of carrying NX_MIGRATE_USE_LOCAL.
    process.argv = ['node', 'nx', 'migrate', '--run-id=run-1'];

    const exitCode = await runMigration();

    expect(exitCode).toBe(0);
    expect(mockResolveRunTarget).not.toHaveBeenCalled();
    expect(mockResolveVersionWithProvenance).not.toHaveBeenCalled();
    expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
    expect(mockRunNxArgvSync.mock.calls[0][0]).toEqual([
      '_migrate',
      '--run-id=run-1',
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'outlives a Ctrl+C while the local nx it runs handles it',
    async () => {
      process.argv = ['node', 'nx', 'migrate', '--run-id=run-1'];
      // Another listener would catch the signal whatever the code under test does.
      expect(process.listenerCount('SIGINT')).toBe(0);
      mockRunNxArgvSync.mockImplementation(() => {
        process.kill(process.pid, 'SIGINT');
      });

      const exitCode = await runMigration();

      expect(exitCode).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(0);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'ends interrupted when a Ctrl+C ends the local nx it runs',
    async () => {
      process.argv = ['node', 'nx', 'migrate', '--run-id=run-1'];
      const nxBin = join(mkdtempSync(join(tmpdir(), 'guard-wiring-')), 'nx.js');
      writeFileSync(nxBin, `process.kill(process.pid, 'SIGINT');`);
      const { runNxArgvSync } = await vi.importActual<
        typeof import('../../utils/child-process')
      >('../../utils/child-process');
      mockRunNxArgvSync.mockImplementation((argv, options) =>
        runNxArgvSync(argv, { ...options, nxBin })
      );
      // A real `kill` would signal this test worker, and a real
      // `removeAllListeners` would strip its SIGINT handling.
      vi.spyOn(process, 'removeAllListeners').mockReturnValue(process);
      const kill = vi
        .spyOn(process, 'kill')
        .mockImplementation((() => true) as never);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('exited');
      }) as never);

      await runMigration();

      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
      expect(exit).toHaveBeenCalledWith(130);
    }
  );

  it('runs the local nx instead of installing the temp CLI when routed to local-nx', async () => {
    mockResolveRunTarget.mockResolvedValue('local-nx');

    const exitCode = await runMigration();

    expect(exitCode).toBe(0);
    expect(mockResolveVersionWithProvenance).not.toHaveBeenCalled();
    expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
    expect(mockRunNxArgvSync.mock.calls[0][0]).toEqual([
      '_migrate',
      '--run-migration=@nx/js:gen',
    ]);
  });

  it('neither installs the temp CLI nor runs the local nx when the router refuses', async () => {
    mockResolveRunTarget.mockRejectedValue(
      new Error('neither side supports the flag')
    );

    const exitCode = await runMigration();

    expect(exitCode).toBe(1);
    expect(mockResolveVersionWithProvenance).not.toHaveBeenCalled();
    expect(mockRunNxArgvSync).not.toHaveBeenCalled();
  });

  it('spawns the entry point the temp installation declares, not a fixed layout', async () => {
    const tmpDir = stubTempCliInstall({ nx: './dist/bin/nx.js' });

    try {
      const exitCode = await runMigration();

      expect(exitCode).toBe(0);
      expect(mockRunNxArgvSync).toHaveBeenCalledTimes(1);
      expect(mockRunNxArgvSync.mock.calls[0][0]).toEqual([
        '_migrate',
        '--run-migration=@nx/js:gen',
      ]);
      expect(mockRunNxArgvSync.mock.calls[0][1]).toMatchObject({
        nxBin: join(tmpDir, 'node_modules', 'nx', 'dist', 'bin', 'nx.js'),
      });
      expect(
        mockExecSync.mock.calls.filter(([cmd]: [string]) =>
          cmd.includes('_migrate')
        )
      ).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('installs the exact nx version whose provenance was verified', async () => {
    const tmpDir = stubTempCliInstall({ nx: './dist/bin/nx.js' });

    try {
      await runMigration();

      expect(
        JSON.parse(readFileSync(join(tmpDir, 'package.json'), 'utf-8'))
          .dependencies
      ).toEqual({ nx: '23.2.0' });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to the temp installation shim when its manifest names no nx bin', async () => {
    const tmpDir = stubTempCliInstall();
    process.argv = [...process.argv, '--commit-prefix=chore(repo): '];
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    try {
      const exitCode = await runMigration();

      expect(exitCode).toBe(0);
      expect(mockRunNxArgvSync).not.toHaveBeenCalled();
      expect(mockExecSync).toHaveBeenCalledWith(
        `${join(
          tmpDir,
          'node_modules',
          '.bin',
          'nx'
        )} _migrate --run-migration=@nx/js:gen '--commit-prefix=chore(repo): '`,
        expect.objectContaining({ windowsHide: true })
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not hand off to an nx installed above the temp directory', async () => {
    // The temp installation declares nx itself, so a hoisted nx above it is
    // one nobody asked for, and the system temp directory is shared.
    const tmpDir = realpathSync(
      mkdtempSync(join(tmpdir(), 'guard-wiring-temp-cli-'))
    );
    const installDir = join(tmpDir, 'install');
    mkdirSync(join(tmpDir, 'node_modules', 'nx'), { recursive: true });
    writeFileSync(
      join(tmpDir, 'node_modules', 'nx', 'package.json'),
      JSON.stringify({ name: 'nx', bin: { nx: './dist/bin/nx.js' } })
    );
    mkdirSync(installDir, { recursive: true });
    mockCreateTempInstallDirectory.mockReturnValue(installDir);

    try {
      const exitCode = await runMigration();

      expect(exitCode).toBe(0);
      expect(mockRunNxArgvSync).not.toHaveBeenCalled();
      expect(mockExecSync).toHaveBeenCalledWith(
        `${join(
          installDir,
          'node_modules',
          '.bin',
          'nx'
        )} _migrate --run-migration=@nx/js:gen`,
        expect.objectContaining({ windowsHide: true })
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
