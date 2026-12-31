import {
  buildErrorResult,
  buildSuccessResult,
  getRequiredInput,
  writeAiOutput,
} from './ai-output';

describe('buildErrorResult hints', () => {
  it('NETWORK_ERROR points at network/sandbox config and the --preset=empty escape hatch', () => {
    const hints = buildErrorResult('boom', 'NETWORK_ERROR').hints.join('\n');
    expect(hints).toMatch(/sandbox configuration/);
    expect(hints).toMatch(/--preset=empty/);
  });

  it('TEMPLATE_CLONE_FAILED points at the template name and still offers the escape hatch', () => {
    const hints = buildErrorResult('boom', 'TEMPLATE_CLONE_FAILED').hints.join(
      '\n'
    );
    expect(hints).toMatch(/template name/);
    expect(hints).toMatch(/--preset=empty/);
  });

  it('unknown codes fall through to generic hints', () => {
    const hints = buildErrorResult('boom', 'UNKNOWN').hints.join('\n');
    expect(hints).toMatch(/github\.com\/nrwl\/nx\/issues/);
  });
});

describe('agent workspace choices', () => {
  it('asks for both missing choices without suggesting a CI default', () => {
    const result = getRequiredInput({});
    expect(result?.stage).toBe('needs_input');
    expect(result?.message).toContain('which workspace type');
    expect(result?.message).toContain('Nx Cloud CI (beta)');
    expect(result?.exampleCommand).toContain('--ci=<choice>');
  });

  it.each([{ template: 'react' }, { preset: 'empty' }, { preset: 'react' }])(
    'requires a CI choice even with %o',
    (source) => {
      const result = getRequiredInput(source);
      expect(result).toMatchObject({
        stage: 'needs_input',
        success: false,
        title: 'CI Selection Required',
      });
      expect(result?.message).toContain(
        'Would you like to set up Nx Cloud CI (beta)?'
      );
      expect(result?.message).toContain(
        '--ci=nx-cloud for Yes or --ci=skip for No'
      );
      expect(result?.templates).toBeUndefined();
    }
  );

  it.each(['nx-cloud', 'skip', 'github', 'gitlab'] as const)(
    'preserves the explicit %s choice and only asks for missing input',
    (nxCloud) => {
      const result = getRequiredInput({ nxCloud });
      expect(result?.message).not.toContain('Would you like');
      expect(result?.exampleCommand).toContain(`--ci=${nxCloud}`);
      expect(getRequiredInput({ template: 'react', nxCloud })).toBeUndefined();
      expect(getRequiredInput({ preset: 'empty', nxCloud })).toBeUndefined();
    }
  );
});

describe('success output', () => {
  const options = {
    workspacePath: '/workspaces/my-nx-repo',
    workspaceName: 'my-nx-repo',
    template: 'nrwl/typescript-template',
  };

  beforeEach(() => {
    vi.stubEnv('CLAUDECODE', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('requires approval before publishing and gives the agent the onboarding command', () => {
    const result = buildSuccessResult({ ...options, nxCloudCI: true });
    expect(result.cloudCi).toEqual({
      beforePush: expect.stringContaining(
        'approval before creating a GitHub repository or pushing'
      ),
      afterPush: 'npx nx-cloud onboard --json --skip-ci-optimization',
      nextSteps: expect.stringMatching(
        /commit .*nx.json.*push.*watch the first pipeline/
      ),
    });
    expect(result.userNextSteps).toBeUndefined();
  });

  it('leaves GitHub App installation to the user and waits for confirmation', () => {
    const result = buildSuccessResult({ ...options, nxCloudCI: true });
    const instructions = result.cloudCi?.nextSteps;
    expect(instructions).toMatch(
      /github_app_install.*print .*verificationUri in chat/
    );
    expect(instructions).toContain(
      'Do not open a browser or install the app yourself'
    );
    expect(instructions).toContain(
      'Wait for their confirmation before running nextCommand'
    );
  });

  it('omits next steps and the display block without a Cloud connect URL', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const result = buildSuccessResult(options);
    expect(result.cloudCi).toBeUndefined();

    expect(result).toEqual({
      stage: 'complete',
      success: true,
      result: {
        title: 'Nx Workspace Created Successfully',
        ...options,
      },
      docs: {
        gettingStarted: 'https://nx.dev/getting-started/intro',
        nxCloud: 'https://nx.dev/ci/intro/why-nx-cloud',
      },
    });
    expect(result).not.toHaveProperty('userNextSteps');

    writeAiOutput(result);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(result) + '\n'
    );
    expect(JSON.parse(write.mock.calls[0][0] as string)).not.toHaveProperty(
      'userNextSteps'
    );
  });

  it('includes next steps and the display block with a Cloud connect URL', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const nxCloudConnectUrl = 'https://cloud.nx.app/connect/example';
    const result = buildSuccessResult({ ...options, nxCloudConnectUrl });

    expect(result.userNextSteps).toEqual({
      description:
        'CRITICAL: Show the user these exact steps to complete setup.',
      steps: [
        {
          title: 'Connect to Nx Cloud (Recommended)',
          url: nxCloudConnectUrl,
          note: 'Complete setup to enable remote caching and CI insights',
        },
      ],
    });

    writeAiOutput(result);

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(1, JSON.stringify(result) + '\n');
    expect(write).toHaveBeenNthCalledWith(
      2,
      '\n---USER_NEXT_STEPS---\n' +
        '[DISPLAY] Show the user these next steps to complete setup:\n\n' +
        `1. Connect to Nx Cloud (Recommended): ${nxCloudConnectUrl}\n` +
        '   Complete setup to enable remote caching and CI insights\n' +
        '---END---\n'
    );
  });

  it('omits the display block for explicitly empty next steps', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const result = buildSuccessResult(options);
    result.userNextSteps = { description: 'Show these steps.', steps: [] };

    writeAiOutput(result);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(result) + '\n'
    );
  });
});

describe('Antigravity and Grok Build detection', () => {
  const aiEnvVars = [
    'CLAUDECODE',
    'CLAUDE_CODE',
    'OPENCODE',
    'CODEX_THREAD_ID',
    'SUPERSET_AGENT_ID',
    'COPILOT_CLI',
    'REPL_ID',
    'PAGER',
    'CURSOR_TRACE_ID',
    'COMPOSER_NO_INTERACTION',
    'GEMINI_CLI',
    'ANTIGRAVITY_AGENT',
    'GROK_SESSION_ID',
    'GROK_AGENT',
  ];

  beforeEach(() => {
    vi.resetModules();
    for (const key of aiEnvVars) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('does not detect Antigravity when ANTIGRAVITY_AGENT is unset', async () => {
    const { isAntigravity, isAiAgent, detectAiAgentName } =
      await import('./ai-output');

    expect(isAntigravity()).toBe(false);
    expect(isAiAgent()).toBe(false);
    expect(detectAiAgentName()).toBeNull();
  });

  it('detects Antigravity when ANTIGRAVITY_AGENT is set', async () => {
    vi.stubEnv('ANTIGRAVITY_AGENT', '1');
    const { isAntigravity, isAiAgent, detectAiAgentName } =
      await import('./ai-output');

    expect(isAntigravity()).toBe(true);
    expect(isAiAgent()).toBe(true);
    expect(detectAiAgentName()).toBe('antigravity');
  });

  it('detects Grok Build when GROK_SESSION_ID is set', async () => {
    vi.stubEnv('GROK_SESSION_ID', 'session-abc');
    const { isGrok, isAiAgent, detectAiAgentName } =
      await import('./ai-output');

    expect(isGrok()).toBe(true);
    expect(isAiAgent()).toBe(true);
    expect(detectAiAgentName()).toBe('grok');
  });

  it('does not detect Grok Build from a GROK_AGENT the user set', async () => {
    vi.stubEnv('GROK_AGENT', 'my-agent');
    const { isGrok, isAiAgent, detectAiAgentName } =
      await import('./ai-output');

    expect(isGrok()).toBe(false);
    expect(isAiAgent()).toBe(false);
    expect(detectAiAgentName()).toBeNull();
  });
});
