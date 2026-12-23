import {
  createWorkspace,
  extractConnectUrl,
  resolveTemplateShorthand,
} from './create-workspace';
import { downloadTemplate } from './utils/template/download-template';
import {
  connectToNxCloudForTemplate,
  createNxCloudOnboardingUrl,
  openCloudSetupUrl,
  readNxCloudToken,
} from './utils/nx/nx-cloud';
import { execAndWait, spawnAndWait } from './utils/child-process-utils';
import { setupCI } from './utils/ci/setup-ci';
import { createEmptyWorkspace } from './create-empty-workspace';
import {
  hasGitRemote,
  initializeGitRepo,
  pushNxCloudId,
  pushToGitHub,
  VcsPushStatus,
} from './utils/git/git';
import type { Mock } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('./utils/template/download-template', () => ({
  downloadTemplate: vi.fn(),
}));

vi.mock('./utils/child-process-utils', () => ({
  execAndWait: vi.fn(async () => undefined),
  spawnAndWait: vi.fn(),
}));

vi.mock('./utils/ci/is-ci', () => ({ isCI: () => false }));
vi.mock('./utils/ci/setup-ci', () => ({ setupCI: vi.fn() }));
vi.mock('./create-empty-workspace', () => ({ createEmptyWorkspace: vi.fn() }));
vi.mock('./create-sandbox', () => ({ createSandbox: vi.fn() }));

vi.mock('./utils/git/git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/git/git')>()),
  hasGitRemote: vi.fn(),
  initializeGitRepo: vi.fn(),
  pushNxCloudId: vi.fn(),
  pushToGitHub: vi.fn(),
}));

vi.mock('./utils/ai/ai-output', () => ({
  isAiAgent: () => true,
  logProgress: () => undefined,
}));

vi.mock('./utils/nx/nx-cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/nx/nx-cloud')>()),
  connectToNxCloudForTemplate: vi.fn(),
  readNxCloudToken: vi.fn(),
  createNxCloudOnboardingUrl: vi.fn(),
  openCloudSetupUrl: vi.fn(),
}));

describe('createWorkspace - template flow', () => {
  it('refuses to overwrite an existing directory unless scaffolding in place', async () => {
    const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-cw-')));
    mkdirSync(join(tmpDir, 'existing'));
    try {
      await expect(
        createWorkspace(undefined, {
          template: 'nrwl/empty-template',
          name: 'existing',
          workingDir: tmpDir,
          packageManager: 'npm',
          nxCloud: 'skip',
        } as any)
      ).rejects.toMatchObject({ code: 'DIRECTORY_EXISTS' });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects templates that escape the nrwl org via path traversal', async () => {
    for (const template of [
      'nrwl/../evil',
      'nrwl/../../evil/repo',
      'nrwl/..\\evil\\repo',
      'nrwl/',
    ]) {
      await expect(
        createWorkspace(undefined, {
          template,
          name: 'proj',
          packageManager: 'npm',
          nxCloud: 'skip',
          workingDir: tmpdir(),
        } as any)
      ).rejects.toThrow(/Invalid template/);
    }
  });

  it('should strip template AI agent files when --aiAgents=none was passed', async () => {
    const { root, workspace } = await scaffoldTemplate({ aiAgents: ['none'] });
    try {
      expect(existsSync(join(workspace, '.claude'))).toBe(false);
      expect(existsSync(join(workspace, '.agents'))).toBe(false);
      expect(existsSync(join(workspace, '.cursor'))).toBe(false);
      expect(existsSync(join(workspace, '.github/agents'))).toBe(false);
      expect(existsSync(join(workspace, 'CLAUDE.md'))).toBe(false);
      expect(existsSync(join(workspace, 'AGENTS.md'))).toBe(false);
      expect(existsSync(join(workspace, 'opencode.json'))).toBe(false);
      expect(
        readFileSync(join(workspace, '.github/workflows/ci.yml'), 'utf-8')
      ).toBe('name: CI\n');
      expect(readFileSync(join(workspace, 'README.md'), 'utf-8')).toBe(
        '# workspace\n'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('should keep template AI agent files when the flag is omitted', async () => {
    const { root, workspace } = await scaffoldTemplate({});
    try {
      expect(existsSync(join(workspace, '.claude/settings.json'))).toBe(true);
      expect(existsSync(join(workspace, 'AGENTS.md'))).toBe(true);
      expect(existsSync(join(workspace, '.github/workflows/ci.yml'))).toBe(
        true
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('should strip template AI agent files when a direct caller passes an empty list', async () => {
    const { root, workspace } = await scaffoldTemplate(undefined, []);
    try {
      expect(existsSync(join(workspace, '.claude'))).toBe(false);
      expect(existsSync(join(workspace, '.github/workflows/ci.yml'))).toBe(
        true
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const gitCommit = {
  name: 'Example',
  email: 'example@example.com',
  message: 'Initial commit',
};

describe('createWorkspace - Nx Cloud CI', () => {
  let root: string;
  let directory: string;
  const options = {
    nxCloud: 'nx-cloud',
    skipGit: false,
    commit: gitCommit,
  } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NX_CLOUD_CLIENT_BUNDLE_PATH', undefined);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-cloud-ci-')));
    directory = join(root, 'example');
    mockTemplateWithCloudMarkers();
    vi.mocked(initializeGitRepo).mockImplementation(async () => {
      mkdirSync(join(directory, '.git'));
    });
    vi.mocked(hasGitRemote).mockResolvedValue(false);
    vi.mocked(pushToGitHub).mockResolvedValue(VcsPushStatus.PushedToVcs);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('pushes the pipeline, onboards without optimization, then pushes nxCloudId', async () => {
    const result = await createTemplateWorkspace(root, options);
    expect(downloadTemplate).toHaveBeenCalledWith(
      'nrwl/empty-template',
      directory,
      true
    );
    expect(setupCI).toHaveBeenCalledWith(directory, 'nx-cloud', 'main');
    expect(setupCI).toHaveBeenCalledBefore(initializeGitRepo);
    expect(pushToGitHub).toHaveBeenCalledBefore(spawnAndWait);
    expect(spawnAndWait).toHaveBeenCalledWith(
      'npx',
      ['nx-cloud', 'onboard', '--skip-ci-optimization'],
      directory
    );
    expect(spawnAndWait).toHaveBeenCalledBefore(pushNxCloudId);
    expect(pushNxCloudId).toHaveBeenCalledExactlyOnceWith(
      directory,
      'main',
      undefined
    );
    expect(connectToNxCloudForTemplate).not.toHaveBeenCalled();
    expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
    expect(openCloudSetupUrl).not.toHaveBeenCalled();
    expect(result.connectUrl).toBeUndefined();
    expect(result.nxCloudInfo).toBeUndefined();
    const readme = readFileSync(join(directory, 'README.md'), 'utf-8');
    expect(readme).toContain('.nx/pipelines/ci.yaml');
    expect(readme).not.toContain('<!-- BEGIN: nx-cloud -->');
    expect(
      JSON.parse(readFileSync(join(directory, 'package.json'), 'utf-8'))
    ).not.toHaveProperty('devDependencies');
  });

  it('uses the nx-cloud package when testing a local client bundle', async () => {
    vi.stubEnv('NX_CLOUD_CLIENT_BUNDLE_PATH', '/local/bundle');
    await createTemplateWorkspace(root, options);
    expect(spawnAndWait).toHaveBeenCalledWith(
      'npx',
      [
        '--yes',
        '--package=nx-cloud',
        'nx-cloud',
        'onboard',
        '--skip-ci-optimization',
      ],
      directory,
      {
        env: {
          NODE_PATH: expect.stringContaining(join(directory, 'node_modules')),
        },
      }
    );
  });

  it.each(['github', 'gitlab', 'azure', 'circleci', 'bitbucket-pipelines'])(
    'replaces the starter workflow with the requested %s workflow',
    async (provider) => {
      vi.mocked(connectToNxCloudForTemplate).mockResolvedValueOnce(null);
      vi.mocked(createNxCloudOnboardingUrl).mockResolvedValueOnce(
        'https://example.org/connect/example'
      );
      const result = await createTemplateWorkspace(root, {
        nxCloud: provider,
        useGitHub: provider === 'github',
        defaultBase: 'trunk',
        skipGit: false,
        skipGitHubPush: true,
        interactive: false,
      });
      expect(downloadTemplate).toHaveBeenCalledWith(
        'nrwl/empty-template',
        directory,
        true
      );
      expect(setupCI).toHaveBeenCalledExactlyOnceWith(
        directory,
        provider,
        'trunk'
      );
      expect(setupCI).toHaveBeenCalledBefore(initializeGitRepo);
      expect(result.nxCloudInfo?.includes('github.com/new')).toBe(
        provider === 'github'
      );
      expect(pushToGitHub).not.toHaveBeenCalled();
      expect(spawnAndWait).not.toHaveBeenCalled();
    }
  );

  it('uses the same pipeline and onboarding for a custom preset', async () => {
    mkdirSync(directory);
    vi.mocked(createEmptyWorkspace).mockResolvedValue(directory);
    await createWorkspace('ts', {
      ...options,
      name: 'example',
      packageManager: 'npm',
    });
    expect(setupCI).toHaveBeenCalledExactlyOnceWith(
      directory,
      'nx-cloud',
      'main'
    );
    expect(spawnAndWait).toHaveBeenCalledWith(
      'npx',
      ['nx-cloud', 'onboard', '--skip-ci-optimization'],
      directory
    );
    expect(spawnAndWait).toHaveBeenCalledBefore(pushNxCloudId);
    expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'defers publishing and onboarding without prompts (remote: %s)',
    async (remote) => {
      vi.mocked(hasGitRemote).mockResolvedValue(remote);
      const result = await createTemplateWorkspace(root, {
        ...options,
        interactive: false,
      });
      expect(setupCI).toHaveBeenCalledWith(directory, 'nx-cloud', 'main');
      expect(pushToGitHub).not.toHaveBeenCalled();
      expect(spawnAndWait).not.toHaveBeenCalled();
      expect(result.nxCloudInfo).toContain('--skip-ci-optimization');
    }
  );

  it('uses an existing remote without offering to create another repo', async () => {
    vi.mocked(hasGitRemote).mockResolvedValue(true);
    const result = await createTemplateWorkspace(root, options);
    expect(pushToGitHub).not.toHaveBeenCalled();
    expect(spawnAndWait).toHaveBeenCalledTimes(1);
    expect(pushNxCloudId).not.toHaveBeenCalled();
    expect(result.nxCloudInfo).toContain(
      'Commit and push the workspace, including .nx/pipelines/ci.yaml and nx.json'
    );
    expect(result.nxCloudInfo).toContain(
      'first push, run "npx nx-cloud onboard --skip-ci-optimization" again'
    );
  });

  it('keeps the pipeline and explains how to finish without a push', async () => {
    vi.mocked(pushToGitHub).mockResolvedValue(
      VcsPushStatus.OptedOutOfPushingToVcs
    );
    const result = await createTemplateWorkspace(root, options);
    expect(setupCI).toHaveBeenCalledTimes(1);
    expect(spawnAndWait).not.toHaveBeenCalled();
    expect(result.nxCloudInfo).toContain('Push this workspace to GitHub');
    expect(result.nxCloudInfo).toContain(
      'npx nx-cloud onboard --skip-ci-optimization'
    );
    expect(pushNxCloudId).not.toHaveBeenCalled();
  });

  it('keeps the new workspace usable when onboarding fails', async () => {
    vi.mocked(spawnAndWait).mockRejectedValueOnce({ code: 1 });
    const result = await createTemplateWorkspace(root, options);
    expect(result.directory).toBe(directory);
    expect(result.nxCloudInfo).toContain(
      'npx nx-cloud onboard --skip-ci-optimization'
    );
    expect(pushNxCloudId).not.toHaveBeenCalled();
    expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
  });

  it('reports a failed follow-up push without failing workspace creation', async () => {
    vi.mocked(pushNxCloudId).mockRejectedValueOnce(new Error('Push rejected'));
    const result = await createTemplateWorkspace(root, {
      ...options,
      defaultBase: 'trunk',
    });
    expect(result.directory).toBe(directory);
    expect(result.nxCloudInfo).toContain(
      'Could not publish nxCloudId to trunk'
    );
    expect(result.nxCloudInfo).toContain('Push rejected');
  });

  it('omits the starter workflow and generates no CI on No', async () => {
    const result = await createTemplateWorkspace(root, {
      ...options,
      nxCloud: 'skip',
      interactive: true,
    });
    expect(result.nxCloudInfo).toBeUndefined();
    expect(downloadTemplate).toHaveBeenCalledWith(
      'nrwl/empty-template',
      directory,
      true
    );
    expect(setupCI).not.toHaveBeenCalled();
    expect(pushToGitHub).not.toHaveBeenCalled();
    expect(spawnAndWait).not.toHaveBeenCalled();
    expect(pushNxCloudId).not.toHaveBeenCalled();
    expect(connectToNxCloudForTemplate).not.toHaveBeenCalled();
    expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
  });
});

describe('createWorkspace - template flow when Nx Cloud requires a login', () => {
  const originalNxCloudApi = process.env.NX_CLOUD_API;
  const originalNrwlApi = process.env.NRWL_API;
  let root: string;

  beforeEach(() => {
    delete process.env.NX_CLOUD_API;
    delete process.env.NRWL_API;
    vi.clearAllMocks();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-login-')));
    mockTemplateWithCloudMarkers();
  });

  afterEach(() => {
    restoreEnv('NX_CLOUD_API', originalNxCloudApi);
    restoreEnv('NRWL_API', originalNrwlApi);
    rmSync(root, { recursive: true, force: true });
  });

  it('should finish with login steps when the connect fails with NX_CLOUD_LOGIN_REQUIRED', async () => {
    (connectToNxCloudForTemplate as Mock).mockRejectedValue(
      Object.assign(new Error('x'), {
        code: 'NX_CLOUD_LOGIN_REQUIRED',
        nxCloudUrl: 'https://eu.nx.app',
      })
    );

    expectLoginRequired(await createTemplateWorkspace(root));
  });

  it('should finish with login steps when the connect fails with a 401', async () => {
    (connectToNxCloudForTemplate as Mock).mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );

    expectLoginRequired(await createTemplateWorkspace(root));
  });

  it('should rethrow other connect errors', async () => {
    const error = new Error('boom');
    (connectToNxCloudForTemplate as Mock).mockRejectedValue(error);

    await expect(createTemplateWorkspace(root)).rejects.toBe(error);
  });

  it('should commit the README without its markers and push nothing more after the first push', async () => {
    (connectToNxCloudForTemplate as Mock).mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { status: 401 })
    );
    const readmeAtFirstCommit = recordReadmeAtFirstCommit();

    const result = await createTemplateWorkspace(root, {
      skipGit: false,
      commit: gitCommit,
    });

    expectLoginRequired(result);
    expect(result.pushedToVcs).toBe(VcsPushStatus.PushedToVcs);
    expect(readmeAtFirstCommit()).toBe('# workspace\nCloud section\n');
    expect(pushToGitHub).toHaveBeenCalledTimes(1);
    expect(gitCommands()).toEqual([]);
  });
});

describe('createWorkspace - template README with git', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-readme-')));
    mockTemplateWithCloudMarkers();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('should omit the Cloud setup section when Nx Cloud is skipped', async () => {
    const readmeAtFirstCommit = recordReadmeAtFirstCommit();

    await createTemplateWorkspace(root, {
      nxCloud: 'skip',
      skipGit: false,
      commit: gitCommit,
    });

    expect(readmeAtFirstCommit()).toBe('# workspace\n\n');
    expect(pushToGitHub).not.toHaveBeenCalled();
    expect(gitCommands()).toEqual([]);
  });

  it('should add the connect link in a new pushed commit when the repo was pushed', async () => {
    (connectToNxCloudForTemplate as Mock).mockResolvedValue(undefined);
    (createNxCloudOnboardingUrl as Mock).mockResolvedValue(
      'https://cloud.nx.app/connect/abc'
    );
    const readmeAtFirstCommit = recordReadmeAtFirstCommit();

    await createTemplateWorkspace(root, { skipGit: false, commit: gitCommit });

    expect(readmeAtFirstCommit()).toContain('<!-- BEGIN: nx-cloud -->');
    expect(readFileSync(join(root, 'example', 'README.md'), 'utf-8')).toContain(
      'https://cloud.nx.app/connect/abc'
    );
    expect(gitCommands()).toEqual([
      'git add README.md',
      'git commit -m "chore: add Nx Cloud setup link to README"',
      'git push',
    ]);
  });
});

describe('extractConnectUrl', () => {
  test('should extract the correct URL from the given string', () => {
    const inputString = `
         NX   Your Nx Cloud workspace is ready.

        To claim it, connect it to your Nx Cloud account:
        - Push your repository to your git hosting provider.
        - Go to the following URL to connect your workspace to Nx Cloud:

        https://staging.nx.app/connect/O8dfB0jYgvd
        `;
    const expectedUrl = 'https://staging.nx.app/connect/O8dfB0jYgvd';
    expect(extractConnectUrl(inputString)).toBe(expectedUrl);
  });

  test('should return null if no URL is present', () => {
    const inputString = `
         NX   Your Nx Cloud workspace is ready.

        To claim it, connect it to your Nx Cloud account:
        - Push your repository to your git hosting provider.
        - Go to the following URL to connect your workspace to Nx Cloud:

        No URL here.
        `;
    expect(extractConnectUrl(inputString)).toBeNull();
  });

  test('should handle URLs with different domains and paths', () => {
    const inputString = `
         NX   Your Nx Cloud workspace is ready.

        To claim it, connect it to your Nx Cloud account:
        - Push your repository to your git hosting provider.
        - Go to the following URL to connect your workspace to Nx Cloud:

        https://example.com/connect/abcd1234
        `;
    const expectedUrl = 'https://example.com/connect/abcd1234';
    expect(extractConnectUrl(inputString)).toBe(expectedUrl);
  });

  test('should handle URLs with query parameters and fragments', () => {
    const inputString = `
         NX   Your Nx Cloud workspace is ready.

        To claim it, connect it to your Nx Cloud account:
        - Push your repository to your git hosting provider.
        - Go to the following URL to connect your workspace to Nx Cloud:

        https://example.com/connect/abcd1234?query=param#fragment
        `;
    const expectedUrl =
      'https://example.com/connect/abcd1234?query=param#fragment';
    expect(extractConnectUrl(inputString)).toBe(expectedUrl);
  });
});

describe('resolveTemplateShorthand', () => {
  test('should resolve angular shorthand', () => {
    expect(resolveTemplateShorthand('angular')).toBe('nrwl/angular-template');
  });

  test('should resolve react shorthand', () => {
    expect(resolveTemplateShorthand('react')).toBe('nrwl/react-template');
  });

  test('should resolve typescript shorthand', () => {
    expect(resolveTemplateShorthand('typescript')).toBe(
      'nrwl/typescript-template'
    );
  });

  test('should resolve empty shorthand', () => {
    expect(resolveTemplateShorthand('empty')).toBe('nrwl/empty-template');
  });

  test('should pass through full template names unchanged', () => {
    expect(resolveTemplateShorthand('nrwl/angular-template')).toBe(
      'nrwl/angular-template'
    );
  });

  test('should pass through unknown values unchanged', () => {
    expect(resolveTemplateShorthand('nrwl/custom-template')).toBe(
      'nrwl/custom-template'
    );
  });
});

async function scaffoldTemplate(
  rawArgs: { aiAgents?: string[] } | undefined,
  aiAgents?: string[]
): Promise<{ root: string; workspace: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-ai-')));
  (downloadTemplate as Mock).mockImplementation(
    async (_template: string, directory: string) => {
      writeTemplateFile(join(directory, '.agents/skills/SKILL.md'), '#\n');
      writeTemplateFile(join(directory, '.claude/settings.json'), '{}\n');
      writeTemplateFile(join(directory, '.cursor/skills/SKILL.md'), '#\n');
      writeTemplateFile(join(directory, '.github/agents/ci.agent.md'), '#\n');
      writeTemplateFile(
        join(directory, '.github/workflows/ci.yml'),
        'name: CI\n'
      );
      writeTemplateFile(join(directory, 'opencode.json'), '{}\n');
      writeTemplateFile(join(directory, 'CLAUDE.md'), '# claude\n');
      writeTemplateFile(
        join(directory, 'AGENTS.md'),
        `<!-- nx configuration start-->
# Nx
<!-- nx configuration end-->
`
      );
      writeTemplateFile(join(directory, 'README.md'), '# workspace\n');
      writeTemplateFile(
        join(directory, 'package.json'),
        '{"name":"example"}\n'
      );
    }
  );

  const normalizedAgents =
    aiAgents ?? rawArgs?.aiAgents?.filter((agent) => agent !== 'none') ?? [];

  try {
    await createWorkspace(
      undefined,
      {
        template: 'nrwl/empty-template',
        name: 'example',
        workingDir: root,
        packageManager: 'npm',
        nxCloud: 'skip',
        skipGit: true,
        aiAgents: normalizedAgents,
      } as any,
      rawArgs as any
    );
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }

  return { root, workspace: join(root, 'example') };
}

function createTemplateWorkspace(
  root: string,
  overrides: Record<string, unknown> = {}
) {
  return createWorkspace(undefined, {
    template: 'nrwl/empty-template',
    name: 'example',
    workingDir: root,
    packageManager: 'npm',
    nxCloud: 'yes',
    skipGit: true,
    ...overrides,
  } as any);
}

function mockTemplateWithCloudMarkers(): void {
  (downloadTemplate as Mock).mockImplementation(
    async (_template: string, directory: string) => {
      writeTemplateFile(
        join(directory, 'package.json'),
        '{"name":"example"}\n'
      );
      writeTemplateFile(
        join(directory, 'nx.json'),
        '{"nxCloudUrl":"https://eu.nx.app"}\n'
      );
      writeTemplateFile(
        join(directory, 'README.md'),
        '# workspace\n<!-- BEGIN: nx-cloud -->\nCloud section\n<!-- END: nx-cloud -->\n'
      );
    }
  );
}

/** Mocks a successful git init and push; returns the README as the first commit saw it. */
function recordReadmeAtFirstCommit(): () => string | undefined {
  let readme: string | undefined;
  (initializeGitRepo as Mock).mockImplementation(async (directory: string) => {
    readme = readFileSync(join(directory, 'README.md'), 'utf-8');
  });
  (pushToGitHub as Mock).mockResolvedValue(VcsPushStatus.PushedToVcs);
  return () => readme;
}

/** Git commands run through `execAndWait`; the mocked init and push add none. */
function gitCommands(): string[] {
  return (execAndWait as Mock).mock.calls
    .map(([command]) => command as string)
    .filter((command) => command.startsWith('git '));
}

function expectLoginRequired(
  result: Awaited<ReturnType<typeof createWorkspace>>
): void {
  expect(result.nxCloudLoginRequired).toBe(true);
  const readme = readFileSync(join(result.directory, 'README.md'), 'utf-8');
  expect(readme).toContain('Cloud section');
  expect(readme).not.toContain('nx-cloud -->');
  expect(result.nxCloudInfo).toContain('npx nx@latest login https://eu.nx.app');
  expect(result.nxCloudError).toContain(
    'npx nx@latest login https://eu.nx.app'
  );
  expect(readNxCloudToken).not.toHaveBeenCalled();
  expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
  expect(openCloudSetupUrl).not.toHaveBeenCalled();
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function writeTemplateFile(path: string, contents: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
}
