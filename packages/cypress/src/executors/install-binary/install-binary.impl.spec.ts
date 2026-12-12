import { logger } from '@nx/devkit/utils';
import { type ExecutorContext } from '@nx/devkit/executors';
import { FileLock, openUserLock } from '@nx/devkit/internals/utils';
import { runCommandsExecutor } from '@nx/devkit/internals/executors';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import installBinaryExecutor from './install-binary.impl';

vi.mock('@nx/devkit/internals/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/internals/utils')>()),
  openUserLock: vi.fn(),
}));
vi.mock('@nx/devkit/internals/executors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit/internals/executors')>()),
  runCommandsExecutor: vi.fn(),
}));

const CYPRESS_ENV = [
  'CYPRESS_RUN_BINARY',
  'npm_config_CYPRESS_RUN_BINARY',
  'npm_config_cypress_run_binary',
  'npm_package_config_CYPRESS_RUN_BINARY',
];

describe('installBinaryExecutor', () => {
  let root: string;
  let context: ExecutorContext;
  let savedEnv: Record<string, string | undefined>;
  const lockFile = () => join(root, 'install.lock');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-cypress-install-'));
    context = {
      root,
      cwd: root,
      isVerbose: false,
      projectName: 'workspace',
      projectsConfigurations: {
        version: 2,
        projects: { workspace: { root: '.' } },
      },
      nxJsonConfiguration: {},
      projectGraph: { nodes: {}, dependencies: {} },
    } as ExecutorContext;

    savedEnv = {};
    for (const name of CYPRESS_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }

    // A lock no other test run shares.
    vi.mocked(openUserLock).mockImplementation(() => ({
      lock: new FileLock(lockFile()),
      problems: [],
    }));
    vi.mocked(runCommandsExecutor).mockResolvedValue({
      success: true,
      terminalOutput: '',
    });
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.mocked(runCommandsExecutor).mockReset();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('runs `cypress install` from the project root and streams its output', async () => {
    const result = await installBinaryExecutor({}, context);

    expect(result).toEqual({ success: true });
    expect(vi.mocked(runCommandsExecutor).mock.calls).toEqual([
      [
        expect.objectContaining({
          command: 'cypress install',
          cwd: '.',
          streamOutput: true,
        }),
        context,
      ],
    ]);
  });

  it.each([
    [{ CYPRESS_RUN_BINARY: '/opt/Cypress/Cypress' }, false],
    [{ npm_config_cypress_run_binary: '/opt/Cypress/Cypress' }, false],
    // Cypress reads the first variable that exists, even when it is empty.
    [
      {
        CYPRESS_RUN_BINARY: '',
        npm_config_cypress_run_binary: '/opt/Cypress/Cypress',
      },
      true,
    ],
  ])('with %o, installs: %s', async (env, installs) => {
    Object.assign(process.env, env);

    const result = await installBinaryExecutor({}, context);

    expect(result).toEqual({ success: true });
    expect(runCommandsExecutor).toHaveBeenCalledTimes(installs ? 1 : 0);
  });

  it('fails and says how to skip the install when it fails', async () => {
    vi.mocked(runCommandsExecutor).mockResolvedValue({
      success: false,
      terminalOutput: '',
    });

    const result = await installBinaryExecutor({}, context);

    expect(result).toEqual({ success: false });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('set CYPRESS_INSTALL_BINARY=0')
    );
  });

  describe('lock', () => {
    it('waits for another install that holds the lock', async () => {
      const otherInstall = new FileLock(lockFile());
      otherInstall.lock();

      const result = installBinaryExecutor({}, context);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(runCommandsExecutor).not.toHaveBeenCalled();

      otherInstall.unlock();
      expect(await result).toEqual({ success: true });
      expect(runCommandsExecutor).toHaveBeenCalledTimes(1);
    });

    it('installs without the lock when no lock can be opened', async () => {
      vi.mocked(openUserLock).mockReturnValue({
        lock: null,
        problems: ['first reason', 'second reason'],
      });

      const result = await installBinaryExecutor({}, context);

      expect(result).toEqual({ success: true });
      expect(runCommandsExecutor).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        'Installing the Cypress binary without waiting for other installs: first reason; second reason.'
      );
    });
  });
});
