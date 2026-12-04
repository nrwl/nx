import { dirname, join } from 'path';
import {
  buildMasterInvocation,
  masterBootstrapPrompt,
  masterInvariant,
  type MasterInvocationContext,
} from './invocations';
import { encodeTomlString } from '../definitions';

const runId = '20260715T101530-3f9a1c02';
const ctx: MasterInvocationContext = {
  runId,
  runDirPath: join('/ws', '.nx', 'migrate-runs', runId),
  reconcileCommand: `pnpm exec nx migrate --run-id=${runId}`,
  runbookPath: `.nx/migrate-runs/${runId}/RUNBOOK.md`,
  sentinelPath: `.nx/migrate-runs/${runId}/handoffs/session-complete`,
};

describe('master invocation prompts', () => {
  it.each([
    ['invariant', masterInvariant(ctx)],
    ['bootstrap', masterBootstrapPrompt(ctx)],
  ])(
    '%s names the reconcile command and the runbook on one line without %%',
    (_label, text) => {
      expect(text).toContain(ctx.reconcileCommand);
      expect(text).toContain(ctx.runbookPath);
      expect(text).not.toMatch(/[\r\n%]/);
    }
  );

  it('invariant names the run and forbids inferring progress from the conversation', () => {
    expect(masterInvariant(ctx)).toContain(`driving Nx migrate run ${runId}`);
    expect(masterInvariant(ctx)).toContain('never infer its progress');
  });

  it('invariant ends with the sentinel as the last action, after reporting to the user', () => {
    expect(
      masterInvariant(ctx).endsWith(
        `reports the run complete, tell the user the outcome, then create the file ${ctx.sentinelPath} as your last action; nx closes this session once it exists.`
      )
    ).toBe(true);
    expect(masterBootstrapPrompt(ctx)).not.toContain(ctx.sentinelPath);
  });
});

describe('buildMasterInvocation', () => {
  it('claude-code pre-allows the run-scoped handoff write and appends the invariant ahead of the bootstrap', () => {
    expect(buildMasterInvocation({ id: 'claude-code' }, ctx)).toEqual({
      args: [
        '--allowedTools',
        `Edit(.nx/migrate-runs/${runId}/handoffs/**)`,
        '--append-system-prompt',
        masterInvariant(ctx),
        masterBootstrapPrompt(ctx),
      ],
    });
  });

  it('codex carries the invariant as developer instructions', () => {
    expect(buildMasterInvocation({ id: 'codex' }, ctx)).toEqual({
      args: [
        '-c',
        `developer_instructions=${encodeTomlString(masterInvariant(ctx))}`,
        masterBootstrapPrompt(ctx),
      ],
    });
  });

  it('opencode 1.x carries the invariant through a transient agent config', () => {
    const spec = buildMasterInvocation(
      { id: 'opencode', opencodeMajor: 1 },
      ctx
    );
    expect(spec.args).toEqual([
      '--agent',
      'nx-migrate',
      '--prompt',
      masterBootstrapPrompt(ctx),
    ]);
    expect(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT)).toEqual({
      agent: { 'nx-migrate': { prompt: masterInvariant(ctx) } },
    });
  });

  it('opencode 2.x runs a standalone session whose default build agent carries the invariant', () => {
    const spec = buildMasterInvocation(
      { id: 'opencode', opencodeMajor: 2 },
      ctx
    );
    expect(spec.args).toEqual([
      '--standalone',
      '--prompt',
      masterBootstrapPrompt(ctx),
    ]);
    expect(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT)).toEqual({
      default_agent: 'build',
      agents: {
        build: { system: masterInvariant(ctx), mode: 'primary', hidden: false },
      },
    });
  });

  it('refuses to launch opencode without its version', () => {
    expect(() => buildMasterInvocation({ id: 'opencode' }, ctx)).toThrow(
      'Unhandled OpenCode major version: undefined'
    );
  });

  describe('copilot', () => {
    const originalDirs = process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS;

    afterEach(() => {
      if (originalDirs === undefined) {
        delete process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS;
      } else {
        process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS = originalDirs;
      }
    });

    it('pre-allows the run-scoped handoff write and pins the invariant through a run-scoped instructions file', () => {
      delete process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS;

      const spec = buildMasterInvocation({ id: 'copilot' }, ctx);

      expect(spec).toEqual({
        args: [
          `--allow-tool=write(.nx/migrate-runs/${runId}/handoffs/**)`,
          '--interactive',
          masterBootstrapPrompt(ctx),
        ],
        env: {
          COPILOT_CUSTOM_INSTRUCTIONS_DIRS: `.nx/migrate-runs/${runId}/copilot`,
        },
        files: [
          {
            path: 'copilot/.github/instructions/nx-migrate.instructions.md',
            content: expect.stringContaining(masterInvariant(ctx)),
          },
        ],
      });
      expect(spec.files[0].content).toContain(
        'subagent, do not run nx migrate commands'
      );
      expect(spec.files[0].content).toContain('its latest [nx] line says');
    });

    it('keeps the instruction directories the user configured', () => {
      process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS = '/home/me/instructions';

      expect(buildMasterInvocation({ id: 'copilot' }, ctx).env).toEqual({
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: `/home/me/instructions,.nx/migrate-runs/${runId}/copilot`,
      });
    });
  });

  it('antigravity: adds the directory of its rules file by absolute path and pins the invariant', () => {
    const spec = buildMasterInvocation({ id: 'antigravity' }, ctx);

    expect(spec.files).toEqual([
      {
        path: 'antigravity/AGENTS.md',
        content: expect.stringContaining(masterInvariant(ctx)),
      },
    ]);
    expect(spec.files[0].content).toContain(
      'subagent, do not run nx migrate commands'
    );
    expect(spec.files[0].content).toContain(
      "fails in the terminal sandbox because it can't find or run Node.js or the package manager, run every later nx command outside the sandbox"
    );
    expect(spec.args).toEqual([
      '--add-dir',
      join(ctx.runDirPath, dirname(spec.files[0].path)),
      '--prompt-interactive',
      masterBootstrapPrompt(ctx),
    ]);
  });

  it('grok pre-allows the run-scoped handoff write and appends the invariant ahead of the bootstrap', () => {
    expect(buildMasterInvocation({ id: 'grok' }, ctx)).toEqual({
      args: [
        '--allow',
        `Edit(.nx/migrate-runs/${runId}/handoffs/**)`,
        '--rules',
        masterInvariant(ctx),
        masterBootstrapPrompt(ctx),
      ],
    });
  });
});
