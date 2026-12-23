import { isAiAgent } from './utils/ai/ai-output';
import { createSandbox } from './create-sandbox';
import { createEmptyWorkspace } from './create-empty-workspace';
import { setupCI } from './utils/ci/setup-ci';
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
import {
  initializeGitRepo,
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

vi.mock('./create-sandbox', () => ({ createSandbox: vi.fn() }));
vi.mock('./create-empty-workspace', () => ({ createEmptyWorkspace: vi.fn() }));
vi.mock('./utils/ci/setup-ci', () => ({ setupCI: vi.fn() }));

vi.mock('./utils/template/download-template', () => ({
  downloadTemplate: vi.fn(),
}));

vi.mock('./utils/child-process-utils', () => ({
  execAndWait: vi.fn(async () => undefined),
  spawnAndWait: vi.fn(),
}));

vi.mock('./utils/git/git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/git/git')>()),
  initializeGitRepo: vi.fn(),
  pushToGitHub: vi.fn(),
}));

vi.mock('./utils/ai/ai-output', () => ({
  isAiAgent: vi.fn(() => true),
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

  it('should commit the README without its markers when Nx Cloud is skipped', async () => {
    const readmeAtFirstCommit = recordReadmeAtFirstCommit();

    await createTemplateWorkspace(root, {
      nxCloud: 'skip',
      skipGit: false,
      commit: gitCommit,
    });

    expect(readmeAtFirstCommit()).toBe('# workspace\nCloud section\n');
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

const gitCommit = {
  name: 'Example',
  email: 'example@example.com',
  message: 'Initial commit',
};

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

describe('Nx Cloud CI beta', () => {
  let root: string;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CI', 'false');
    vi.stubEnv('GITHUB_ACTIONS', 'false');
    vi.stubEnv('BUILDKITE', 'false');
    root = mkdtempSync(join(tmpdir(), 'cnw-beta-'));
    mockTemplateWithCloudMarkers();
    (isAiAgent as Mock).mockReturnValue(false);
    (initializeGitRepo as Mock).mockResolvedValue(undefined);
    (pushToGitHub as Mock)
      .mockReset()
      .mockResolvedValue(VcsPushStatus.PushedToVcs);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    (isAiAgent as Mock).mockReturnValue(true);
    rmSync(root, { recursive: true, force: true });
  });
  const beta = {
    nxCloud: 'nx-cloud-ci',
    skipGit: false,
    interactive: true,
    commit: gitCommit,
  };
  it('prepares the starter before pushing and only then starts onboarding', async () => {
    const directory = join(root, 'example');
    (pushToGitHub as Mock).mockImplementationOnce(async () => {
      expect(
        readFileSync(join(directory, '.nx/pipelines/ci.yaml'), 'utf8')
      ).toContain('npx nx affected -t lint test build');
      expect(readFileSync(join(directory, 'README.md'), 'utf8')).not.toContain(
        'nx-cloud'
      );
      return VcsPushStatus.PushedToVcs;
    });
    await createTemplateWorkspace(root, beta);
    expect(downloadTemplate).toHaveBeenCalledWith(
      'nrwl/empty-template',
      directory,
      true
    );
    expect(connectToNxCloudForTemplate).not.toHaveBeenCalled();
    expect(createNxCloudOnboardingUrl).not.toHaveBeenCalled();
    expect(pushToGitHub).toHaveBeenCalledBefore(spawnAndWait as Mock);
    expect(spawnAndWait).toHaveBeenCalledWith(
      'npx',
      ['nx-cloud', 'onboard'],
      directory
    );
  });
  it('keeps the workspace usable if onboarding exits unsuccessfully', async () => {
    (spawnAndWait as Mock).mockRejectedValueOnce(new Error('offline'));
    const result = await createTemplateWorkspace(root, beta);
    expect(result.nxCloudInfo).toContain('resume');
  });
  it.each([true, false])(
    'defers onboarding without publishing (agent %s)',
    async (agent) => {
      (isAiAgent as Mock).mockReturnValue(agent);
      (pushToGitHub as Mock).mockResolvedValueOnce(
        VcsPushStatus.OptedOutOfPushingToVcs
      );
      const result = await createTemplateWorkspace(root, beta);
      if (agent) expect(pushToGitHub).not.toHaveBeenCalled();
      expect(spawnAndWait).not.toHaveBeenCalled();
      expect(result.nxCloudInfo).toContain('push the initial commit');
    }
  );
  it('uses the preset branch and bypasses the provider generator', async () => {
    (createSandbox as Mock).mockResolvedValue(root);
    (createEmptyWorkspace as Mock).mockResolvedValue(root);
    await createWorkspace('apps', {
      ...beta,
      name: 'example',
      packageManager: 'npm',
      ci: 'nx-cloud-ci',
      defaultBase: 'trunk',
      skipGitHubPush: true,
    } as any);
    expect(createEmptyWorkspace).toHaveBeenCalledWith(
      root,
      'example',
      'npm',
      expect.objectContaining({ nxCloud: 'skip', ci: undefined })
    );
    expect(setupCI).not.toHaveBeenCalled();
    const pipeline = readFileSync(join(root, '.nx/pipelines/ci.yaml'), 'utf8');
    expect(pipeline.match(/"trunk"/g)).toHaveLength(4);
    expect(pipeline).toContain('nx-cloud/install-node-modules@v6.2');
    expect(spawnAndWait).not.toHaveBeenCalled();
  });
});
