import { logger, type ExecutorContext } from '@nx/devkit';
import { FileLock, isCI, runCommandsExecutor } from '@nx/devkit/internal';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import installBrowsersExecutor from './install-browsers.impl';

// Stand-ins for /tmp/.nx, its folder for this user, and ~/.nx.
const nxFolders = vi.hoisted(() => ({
  shared: '',
  user: '',
  home: '',
}));

vi.mock('@nx/devkit/internal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nx/devkit/internal')>();
  return {
    ...actual,
    get NX_TMP_DIR() {
      return nxFolders.shared;
    },
    get NX_USER_TMP_DIR() {
      return nxFolders.user;
    },
    get NX_HOME_TMP_DIR() {
      return nxFolders.home;
    },
    homeDirIsDistinctFromSharedTmp: () => true,
    isCI: vi.fn(),
    runCommandsExecutor: vi.fn(),
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

// Stand-ins for the Linux /proc files that identify an nx run.
const procFiles = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) =>
    typeof path === 'string' && procFiles.has(path)
      ? procFiles.get(path)
      : (actual.readFileSync as (...args: unknown[]) => unknown)(
          path,
          ...rest
        )) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const PLAYWRIGHT_ENV = [
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
  'npm_config_playwright_skip_browser_download',
  'npm_package_config_playwright_skip_browser_download',
  'PW_TEST_CONNECT_WS_ENDPOINT',
  'PLAYWRIGHT_BROWSERS_PATH',
  'npm_config_playwright_browsers_path',
  'npm_package_config_playwright_browsers_path',
  'PLAYWRIGHT_SKIP_BROWSER_GC',
  'npm_config_playwright_skip_browser_gc',
  'PLAYWRIGHT_HOST_PLATFORM_OVERRIDE',
  'INIT_CWD',
  'NX_INVOCATION_ANCESTOR_PIDS',
  'TZ',
  'LC_ALL',
];

describe('installBrowsersExecutor', () => {
  let root: string;
  let context: ExecutorContext;
  let savedEnv: Record<string, string | undefined>;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const getuid = Object.getOwnPropertyDescriptor(process, 'getuid');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-playwright-install-'));
    context = {
      root,
      cwd: root,
      isVerbose: false,
      projectName: 'app-e2e',
      projectsConfigurations: {
        version: 2,
        projects: { 'app-e2e': { root: 'apps/app-e2e' } },
      },
      nxJsonConfiguration: {},
      projectGraph: { nodes: {}, dependencies: {} },
    } as ExecutorContext;

    savedEnv = {};
    for (const name of PLAYWRIGHT_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    process.env.PLAYWRIGHT_BROWSERS_PATH = join(root, 'browsers');
    nxFolders.shared = join(root, 'tmp', '.nx');
    nxFolders.user = join(nxFolders.shared, 'user');
    nxFolders.home = join(root, 'home', '.nx');
    mkdirSync(join(root, 'tmp'));
    mkdirSync(join(root, 'home'));

    setPlatform('darwin');
    vi.mocked(isCI).mockReturnValue(false);
    vi.mocked(runCommandsExecutor).mockResolvedValue({
      success: true,
      terminalOutput: '',
    });
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    if (getuid) {
      Object.defineProperty(process, 'getuid', getuid);
    } else {
      delete process.getuid;
    }
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.mocked(runCommandsExecutor).mockReset();
    vi.mocked(spawnSync).mockClear();
    procFiles.clear();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    [['chromium', 'firefox'], 'playwright install chromium firefox'],
    [undefined, 'playwright install'],
  ])(
    'installs %j from the project folder',
    async (browsers, expectedCommand) => {
      const result = await installBrowsersExecutor({ browsers }, context);

      expect(result).toEqual({ success: true });
      expect(logger.error).not.toHaveBeenCalled();
      expect(runCommandsExecutor).toHaveBeenCalledTimes(1);
      expect(runCommandsExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          command: expectedCommand,
          cwd: 'apps/app-e2e',
        }),
        context
      );
    }
  );

  it('fails when the install fails', async () => {
    vi.mocked(runCommandsExecutor).mockResolvedValue({
      success: false,
      terminalOutput: '',
    });

    const result = await installBrowsersExecutor(
      { browsers: ['chromium'] },
      context
    );

    expect(result).toEqual({ success: false });
    // The failure names both opt-outs.
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1')
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('"installBrowsers": false')
    );
  });

  it.each([
    ['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', '1'],
    ['npm_config_playwright_skip_browser_download', 'true'],
  ])('skips the install when %s is %s', async (name, value) => {
    process.env[name] = value;

    const result = await installBrowsersExecutor(
      { browsers: ['chromium'] },
      context
    );

    expect(result).toEqual({ success: true });
    expect(runCommandsExecutor).not.toHaveBeenCalled();
  });

  it.each([
    ['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', '0'],
    ['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'false'],
    // The config can set or clear it, so the graph, not the install, decides
    // whether the tests need a local browser.
    ['PW_TEST_CONNECT_WS_ENDPOINT', 'ws://localhost:3000'],
  ])('installs when %s is %s', async (name, value) => {
    process.env[name] = value;

    await installBrowsersExecutor({ browsers: ['chromium'] }, context);

    expect(commands()).toEqual(['playwright install chromium']);
  });

  // Root can write to any folder, and Node reports every folder as writable on
  // Windows, so the permission check passes regardless.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'skips the install when the browsers folder is not writable',
    async () => {
      const readOnly = join(root, 'read-only');
      mkdirSync(readOnly);
      chmodSync(readOnly, 0o555);
      process.env.PLAYWRIGHT_BROWSERS_PATH = join(readOnly, 'ms-playwright');

      try {
        const result = await installBrowsersExecutor(
          { browsers: ['chromium'] },
          context
        );

        expect(result).toEqual({ success: true });
        expect(runCommandsExecutor).not.toHaveBeenCalled();
      } finally {
        chmodSync(readOnly, 0o755);
      }
    }
  );

  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'with PLAYWRIGHT_BROWSERS_PATH set to 0',
    () => {
      // Playwright keeps the browsers in the playwright-core package of the CLI
      // that runs, and its dry run prints each browser's folder there.
      it.each([
        {
          name: 'skips the install when the folder the dry run names is not writable',
          folder: '.local-browsers',
          writable: false,
          installs: false,
        },
        {
          name: 'installs when the folder the dry run names is writable',
          folder: '.local-browsers',
          writable: true,
          installs: true,
        },
        {
          name: 'installs when the dry run names no playwright-core browsers folder',
          folder: 'ms-playwright',
          writable: false,
          installs: true,
        },
      ])('$name', async ({ folder, writable, installs }) => {
        process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
        const coreFolder = join(root, 'node_modules', 'playwright-core');
        mkdirSync(coreFolder, { recursive: true });
        if (!writable) {
          chmodSync(coreFolder, 0o555);
        }
        vi.mocked(runCommandsExecutor).mockImplementation(
          async ({ command }) => ({
            success: true,
            terminalOutput: command.includes('install --dry-run')
              ? installDryRunOutput(join(coreFolder, folder))
              : '',
          })
        );

        try {
          await installBrowsersExecutor({ browsers: ['chromium'] }, context);

          expect(commands()).toEqual([
            'playwright install --dry-run chromium',
            ...(installs ? ['playwright install chromium'] : []),
          ]);
        } finally {
          chmodSync(coreFolder, 0o755);
        }
      });
    }
  );

  it.each([
    {
      name: "keeps the browsers other Playwright copies use when PLAYWRIGHT_SKIP_BROWSER_GC isn't set",
      userValue: undefined,
      env: { PLAYWRIGHT_SKIP_BROWSER_GC: '1' },
    },
    {
      name: 'leaves the cleanup to PLAYWRIGHT_SKIP_BROWSER_GC when it is set',
      userValue: '0',
      env: undefined,
    },
  ])('$name', async ({ userValue, env }) => {
    if (userValue !== undefined) {
      process.env.PLAYWRIGHT_SKIP_BROWSER_GC = userValue;
    }

    await installBrowsersExecutor({ browsers: ['chromium'] }, context);

    expect(vi.mocked(runCommandsExecutor).mock.calls[0][0].env).toEqual(env);
  });

  describe('lock', () => {
    // The folder guards read process.platform, so they must see the host's.
    beforeEach(() => {
      Object.defineProperty(process, 'platform', platform);
    });

    it.each([
      ['its own folder in the shared temp folder', () => nxFolders.user],
      [
        'the home folder when its shared one is refused',
        () => {
          refuseFolder(nxFolders.user);
          return nxFolders.home;
        },
      ],
      [
        'the home folder when its shared lock file cannot be opened',
        () => {
          blockLockFileIn(nxFolders.user);
          return nxFolders.home;
        },
      ],
    ])(
      'waits for another install that holds the lock in %s',
      async (_, lockFolder) => {
        const otherInstall = new FileLock(lockFileIn(lockFolder()));
        otherInstall.lock();

        const result = installBrowsersExecutor(
          { browsers: ['chromium'] },
          context
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(runCommandsExecutor).not.toHaveBeenCalled();

        otherInstall.unlock();
        expect(await result).toEqual({ success: true });
        expect(commands()).toEqual(['playwright install chromium']);
      }
    );

    it.each([
      [
        'no lock file can be opened',
        () => {
          blockLockFileIn(nxFolders.user);
          blockLockFileIn(nxFolders.home);
        },
      ],
      [
        'no lock folder is usable',
        () => {
          refuseFolder(nxFolders.user);
          refuseFolder(nxFolders.home);
        },
      ],
    ])('installs without the lock when %s', async (_, setUp) => {
      setUp();

      const result = await installBrowsersExecutor(
        { browsers: ['chromium'] },
        context
      );

      expect(result).toEqual({ success: true });
      expect(commands()).toEqual(['playwright install chromium']);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('without waiting for other installs')
      );
    });

    it('keeps unused browsers without the lock', async () => {
      refuseFolder(nxFolders.user);
      refuseFolder(nxFolders.home);
      process.env.PLAYWRIGHT_SKIP_BROWSER_GC = '0';

      await installBrowsersExecutor({ browsers: ['chromium'] }, context);

      expect(vi.mocked(runCommandsExecutor).mock.calls[0][0].env).toEqual({
        PLAYWRIGHT_SKIP_BROWSER_GC: '1',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Installing the Playwright browsers without removing unused ones: the install lock is unavailable.'
      );
    });

    // The ancestry walk judges modes only where process.getuid exists.
    it.skipIf(process.platform === 'win32')(
      'skips the home folder when other accounts can write a folder above it',
      async () => {
        refuseFolder(nxFolders.user);
        // The warning names the folder with links resolved.
        const homeParent = realpathSync(dirname(nxFolders.home));
        chmodSync(homeParent, 0o777);

        const result = await installBrowsersExecutor(
          { browsers: ['chromium'] },
          context
        );

        expect(result).toEqual({ success: true });
        expect(commands()).toEqual(['playwright install chromium']);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(`${homeParent} is writable by other users`)
        );
        expect(existsSync(nxFolders.home)).toBe(false);
      }
    );
  });

  describe('system packages', () => {
    it.each([
      {
        name: 'checks them on Linux in CI',
        os: 'linux',
        ci: true,
        withDeps: undefined,
        checks: true,
      },
      {
        name: 'skips them on Linux outside CI',
        os: 'linux',
        ci: false,
        withDeps: undefined,
        checks: false,
      },
      {
        name: 'skips them when withDeps is false',
        os: 'linux',
        ci: true,
        withDeps: false,
        checks: false,
      },
      {
        name: 'checks them when withDeps is true outside CI',
        os: 'linux',
        ci: false,
        withDeps: true,
        checks: true,
      },
      {
        name: 'skips them on macOS, where Playwright has none',
        os: 'darwin',
        ci: true,
        withDeps: true,
        checks: false,
      },
    ] as const)('$name', async ({ os, ci, withDeps, checks }) => {
      setPlatform(os);
      vi.mocked(isCI).mockReturnValue(ci);
      mockHostCommands({ aptGet: true });
      mockDepsDryRun('confirmed');

      await installBrowsersExecutor(
        { browsers: ['chromium'], withDeps },
        context
      );

      expect(commands()).toEqual([
        ...(checks ? ['playwright install-deps --dry-run chromium'] : []),
        'playwright install chromium',
      ]);
    });

    // A dry run that confirms the packages always skips apt. One that exits 0
    // without confirming them checked nothing, so only `withDeps` installs them.
    it.each([
      {
        name: 'skips them when the dry run confirms them, even with withDeps true',
        dryRun: 'confirmed',
        uid: 1000,
        passwordlessSudo: false,
        withDeps: true,
        installsThem: false,
      },
      {
        name: 'installs them with withDeps true when the dry run exits 0 without confirming them',
        dryRun: 'unconfirmed',
        uid: 1000,
        passwordlessSudo: false,
        withDeps: true,
        installsThem: true,
      },
      {
        name: 'installs them as root when the dry run finds missing packages',
        dryRun: 'missing',
        uid: 0,
        passwordlessSudo: false,
        withDeps: undefined,
        installsThem: true,
      },
      {
        name: 'installs them through passwordless sudo when the dry run finds missing packages',
        dryRun: 'missing',
        uid: 1000,
        passwordlessSudo: true,
        withDeps: undefined,
        installsThem: true,
      },
      {
        name: 'skips them without root or passwordless sudo when the dry run finds missing packages',
        dryRun: 'missing',
        uid: 1000,
        passwordlessSudo: false,
        withDeps: undefined,
        installsThem: false,
      },
      {
        name: 'skips them as root when the dry run exits 0 without confirming them',
        dryRun: 'unconfirmed',
        uid: 0,
        passwordlessSudo: false,
        withDeps: undefined,
        installsThem: false,
      },
    ] as const)(
      '$name',
      async ({ dryRun, uid, passwordlessSudo, withDeps, installsThem }) => {
        setPlatform('linux');
        vi.mocked(isCI).mockReturnValue(true);
        Object.defineProperty(process, 'getuid', {
          value: () => uid,
          configurable: true,
        });
        mockHostCommands({ aptGet: true, passwordlessSudo });
        mockDepsDryRun(dryRun);

        const result = await installBrowsersExecutor(
          { browsers: ['chromium'], withDeps },
          context
        );

        expect(result).toEqual({ success: true });
        expect(commands()).toEqual([
          'playwright install-deps --dry-run chromium',
          ...(installsThem ? ['playwright install-deps chromium'] : []),
          'playwright install chromium',
        ]);
      }
    );

    it('installs them without a dry run on Windows', async () => {
      setPlatform('win32');

      await installBrowsersExecutor(
        { browsers: ['chromium'], withDeps: true },
        context
      );

      expect(commands()).toEqual([
        'playwright install-deps chromium',
        'playwright install chromium',
      ]);
    });

    it('skips them when apt-get is missing', async () => {
      setPlatform('linux');
      mockHostCommands({ aptGet: false });

      await installBrowsersExecutor(
        { browsers: ['chromium'], withDeps: true },
        context
      );

      expect(commands()).toEqual(['playwright install chromium']);
    });

    it('fails without installing the browsers when the system packages fail to install', async () => {
      setPlatform('linux');
      mockHostCommands({ aptGet: true });
      vi.mocked(runCommandsExecutor).mockResolvedValue({
        success: false,
        terminalOutput: '',
      });

      const result = await installBrowsersExecutor(
        { browsers: ['chromium'], withDeps: true },
        context
      );

      expect(result).toEqual({ success: false });
      expect(commands()).toEqual([
        'playwright install-deps --dry-run chromium',
        'playwright install-deps chromium',
      ]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('"withDeps": false')
      );
    });
  });

  describe('within one nx run', () => {
    const fullInstall = [
      'playwright install-deps --dry-run chromium',
      'playwright install chromium',
    ];
    let admin: ExecutorContext;

    beforeEach(() => {
      setPlatform('linux');
      vi.mocked(isCI).mockReturnValue(true);
      mockHostCommands({ aptGet: true });
      mockDepsDryRun('confirmed');
      process.env.NX_INVOCATION_ANCESTOR_PIDS = '4242,4250';
      startRun(4242, 500);
      startRun(4250, 1000);
      addPlaywrightCli(root);
      admin = {
        ...context,
        projectName: 'admin-e2e',
        projectsConfigurations: {
          version: 2,
          projects: {
            ...context.projectsConfigurations.projects,
            'admin-e2e': { root: 'apps/admin-e2e' },
          },
        },
      };
    });

    it("skips another project's install with the same Playwright, browsers and settings", async () => {
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      const result = await installBrowsersExecutor(
        { browsers: ['chromium'] },
        admin
      );

      expect(result).toEqual({ success: true });
      expect(commands()).toEqual(fullInstall);
    });

    it.each([
      [
        'a later run reuses the pid',
        () => startRun(4250, 2000),
        { browsers: ['chromium'] },
      ],
      [
        'another nx command runs inside the same outer nx process',
        () => {
          process.env.NX_INVOCATION_ANCESTOR_PIDS = '4242,4260';
          startRun(4260, 1000);
        },
        { browsers: ['chromium'] },
      ],
      ['the browsers differ', () => {}, { browsers: ['firefox'] }],
      [
        'withDeps differs',
        () => {},
        { browsers: ['chromium'], withDeps: true },
      ],
      [
        'the project has its own Playwright',
        () => addPlaywrightCli(join(root, 'apps/admin-e2e')),
        { browsers: ['chromium'] },
      ],
      [
        'npm config turns on removing unused browsers',
        () => {
          process.env.npm_config_playwright_skip_browser_gc = '0';
        },
        { browsers: ['chromium'] },
      ],
      [
        'the host platform override differs',
        () => {
          process.env.PLAYWRIGHT_HOST_PLATFORM_OVERRIDE = 'mac14-arm64';
        },
        { browsers: ['chromium'] },
      ],
    ])('checks again when %s', async (_, change, options) => {
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      change();
      await installBrowsersExecutor(options, admin);

      expect(commands().slice(fullInstall.length)).toContain(
        `playwright install ${options.browsers.join(' ')}`
      );
    });

    it("keeps a run's record while another run installs", async () => {
      vi.spyOn(process, 'kill').mockReturnValue(true);

      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      process.env.NX_INVOCATION_ANCESTOR_PIDS = '4260';
      startRun(4260, 3000);
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      process.env.NX_INVOCATION_ANCESTOR_PIDS = '4242,4250';
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(commands()).toEqual([...fullInstall, ...fullInstall]);
    });

    it('checks again after an install that removes unused browsers', async () => {
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      // Outside the run, so it has no record of its own.
      delete process.env.NX_INVOCATION_ANCESTOR_PIDS;
      process.env.PLAYWRIGHT_SKIP_BROWSER_GC = '0';
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);
      process.env.NX_INVOCATION_ANCESTOR_PIDS = '4242,4250';
      delete process.env.PLAYWRIGHT_SKIP_BROWSER_GC;
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(commands()).toEqual([
        ...fullInstall,
        ...fullInstall,
        ...fullInstall,
      ]);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'keeps unused browsers until it can remove the records',
      async () => {
        await installBrowsersExecutor({ browsers: ['chromium'] }, context);
        // Owner-only, so the folder guard accepts it as is.
        chmodSync(nxFolders.user, 0o500);
        try {
          process.env.PLAYWRIGHT_SKIP_BROWSER_GC = '0';
          await installBrowsersExecutor({ browsers: ['firefox'] }, admin);
          delete process.env.PLAYWRIGHT_SKIP_BROWSER_GC;
          await installBrowsersExecutor({ browsers: ['chromium'] }, admin);
        } finally {
          chmodSync(nxFolders.user, 0o700);
        }
        process.env.PLAYWRIGHT_SKIP_BROWSER_GC = '0';
        await installBrowsersExecutor({ browsers: ['firefox'] }, admin);

        const firefoxInstalls = vi
          .mocked(runCommandsExecutor)
          .mock.calls.filter(
            ([options]) => options.command === 'playwright install firefox'
          );
        expect(firefoxInstalls.map(([options]) => options.env)).toEqual([
          { PLAYWRIGHT_SKIP_BROWSER_GC: '1' },
          undefined,
        ]);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('without removing unused ones')
        );
        expect(commands()).toEqual([
          ...fullInstall,
          'playwright install-deps --dry-run firefox',
          'playwright install firefox',
          'playwright install-deps --dry-run firefox',
          'playwright install firefox',
        ]);
      }
    );

    it('identifies the run the same way whatever time zone and locale a task sets', async () => {
      setPlatform('darwin');
      vi.mocked(spawnSync).mockImplementation(((
        command: string,
        _args: string[],
        options?: { env?: NodeJS.ProcessEnv }
      ) => {
        if (command !== 'ps') {
          throw new Error(`Unexpected command: ${command}`);
        }
        // ps prints the start time in the time zone and locale it runs with.
        const env = options?.env ?? process.env;
        return { status: 0, stdout: `${env.LC_ALL} ${env.TZ}\n` };
      }) as unknown as typeof spawnSync);

      process.env.TZ = 'America/Los_Angeles';
      process.env.LC_ALL = 'fr_FR.UTF-8';
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      process.env.TZ = 'Asia/Tokyo';
      process.env.LC_ALL = 'de_DE.UTF-8';
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(commands()).toEqual(['playwright install chromium']);
    });

    it('checks again after a failed install', async () => {
      vi.mocked(runCommandsExecutor).mockImplementationOnce(
        async () => depsDryRuns.confirmed
      );
      vi.mocked(runCommandsExecutor).mockImplementationOnce(async () => ({
        success: false,
        terminalOutput: '',
      }));
      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(commands()).toEqual([...fullInstall, ...fullInstall]);
    });

    it('installs in full when the record is unreadable, then records again', async () => {
      mkdirSync(nxFolders.user, { recursive: true, mode: 0o700 });
      writeFileSync(join(nxFolders.user, 'playwright-install-run.json'), '{');

      const result = await installBrowsersExecutor(
        { browsers: ['chromium'] },
        context
      );
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(result).toEqual({ success: true });
      expect(commands()).toEqual(fullInstall);
    });

    it('checks every install outside an nx run', async () => {
      delete process.env.NX_INVOCATION_ANCESTOR_PIDS;
      startRun(process.pid, 1000);

      await installBrowsersExecutor({ browsers: ['chromium'] }, context);
      await installBrowsersExecutor({ browsers: ['chromium'] }, admin);

      expect(commands()).toEqual([...fullInstall, ...fullInstall]);
    });
  });
});

// Field 22 of /proc/<pid>/stat is the start time. The process name in field 2
// can hold spaces.
function startRun(pid: number, startTicks: number): void {
  procFiles.set('/proc/sys/kernel/random/boot_id', 'boot-1\n');
  procFiles.set(
    `/proc/${pid}/stat`,
    [
      `${pid} (node nx) S`,
      ...Array(18).fill('0'),
      String(startTicks),
      '0 0\n',
    ].join(' ')
  );
}

function addPlaywrightCli(folder: string): void {
  mkdirSync(join(folder, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(folder, 'node_modules', '.bin', 'playwright'), '');
}

// Playwright 1.60 and later confirm the packages, or list the missing ones and
// exit 1. Older versions print the apt command. run-commands output can end
// lines with CRLF.
const depsDryRuns = {
  confirmed: {
    success: true,
    terminalOutput: 'All system dependencies are installed.\r\n',
  },
  unconfirmed: {
    success: true,
    terminalOutput:
      'sudo -- sh -c "apt-get update && apt-get install -y --no-install-recommends libasound2"\r\n',
  },
  missing: {
    success: false,
    terminalOutput: 'Missing system dependencies (1):\r\n  libasound2\r\n',
  },
};

// Every other command succeeds.
function mockDepsDryRun(result: keyof typeof depsDryRuns): void {
  vi.mocked(runCommandsExecutor).mockImplementation(async ({ command }) =>
    command.includes('install-deps --dry-run')
      ? depsDryRuns[result]
      : { success: true, terminalOutput: '' }
  );
}

function installDryRunOutput(browsersFolder: string): string {
  return [
    'Chrome for Testing 156.0.8078.4 (playwright chromium v1248)',
    `  Install location:    ${join(browsersFolder, 'chromium-1248')}`,
    '  Download url:        https://cdn.playwright.dev/builds/cft/156.0.8078.4/mac-arm64/chrome-mac-arm64.zip',
    '',
  ].join('\r\n');
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value });
}

function lockFileIn(folder: string): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return join(folder, 'playwright-install.lock');
}

// A folder where the lock file belongs, which the lock can't open.
function blockLockFileIn(folder: string): void {
  mkdirSync(lockFileIn(folder));
}

// A file where a lock folder belongs, which the folder guards refuse.
function refuseFolder(folder: string): void {
  mkdirSync(dirname(folder), { recursive: true });
  writeFileSync(folder, '');
}

function mockHostCommands({
  aptGet,
  passwordlessSudo = false,
}: {
  aptGet: boolean;
  passwordlessSudo?: boolean;
}): void {
  vi.mocked(spawnSync).mockImplementation(((command: string) => {
    if (command === 'apt-get') {
      return aptGet
        ? { status: 0 }
        : { error: new Error('spawnSync apt-get ENOENT') };
    }
    if (command === 'sudo') {
      // `sudo -n` exits 1 when it would ask for a password.
      return { status: passwordlessSudo ? 0 : 1 };
    }
    throw new Error(`Unexpected command: ${command}`);
  }) as unknown as typeof spawnSync);
}

function commands() {
  return vi
    .mocked(runCommandsExecutor)
    .mock.calls.map(([options]) => options.command);
}
