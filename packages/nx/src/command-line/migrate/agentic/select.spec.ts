import type { Mock } from 'vitest';
vi.mock('../../../native-bindings', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  isAiAgent: vi.fn(() => false),
}));
vi.mock('@clack/prompts', () => ({
  autocomplete: vi.fn(),
  isCancel: () => false,
}));
vi.mock('./detect-installed', () => ({
  confirmAgentIdentity: vi.fn(),
  detectInstalledAgents: vi.fn(),
}));
vi.mock('../../../utils/output', () => ({
  output: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { isAiAgent } from '../../../native-bindings';
import { autocomplete } from '@clack/prompts';
import { output } from '../../../utils/output';
import { parseJson } from '../../../utils/json';
import { TempFs } from '../../../internal-testing-utils/temp-fs';
import {
  confirmAgentIdentity,
  detectInstalledAgents,
} from './detect-installed';
import { resolveAgentic } from './select';
import { DetectedInstalledAgent } from './types';

const mockIsAiAgent = isAiAgent as unknown as Mock;
const mockPrompt = autocomplete as unknown as Mock;
const mockDetect = detectInstalledAgents as unknown as Mock;
const mockConfirm = confirmAgentIdentity as unknown as Mock;
const mockOutputLog = output.log as unknown as Mock;
const mockOutputError = output.error as unknown as Mock;
const mockOutputWarn = output.warn as unknown as Mock;

function detected(
  id: 'claude-code' | 'codex' | 'opencode' | 'copilot'
): DetectedInstalledAgent {
  return {
    id,
    displayName: id === 'claude-code' ? 'Claude Code' : id,
    binary: `/usr/local/bin/${id}`,
    source: 'path',
  };
}

const originalStdinTty = process.stdin.isTTY;
const originalStdoutTty = process.stdout.isTTY;

function setTty(enabled: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', {
    configurable: true,
    writable: true,
    value: enabled,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    configurable: true,
    writable: true,
    value: enabled,
  });
}

describe('resolveAgentic', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    mockIsAiAgent.mockReset();
    mockIsAiAgent.mockReturnValue(false);
    mockPrompt.mockReset();
    mockDetect.mockReset();
    mockConfirm.mockReset();
    mockConfirm.mockImplementation(async (_definition, agent) => ({
      kind: 'confirmed',
      agent,
    }));
    mockOutputLog.mockReset();
    mockOutputError.mockReset();
    mockOutputWarn.mockReset();
    // Persisting writes to `<workspaceRoot>/nx.json`; TempFs redirects the
    // workspace root so every fs op hits a throwaway dir, never the real repo.
    tempFs = new TempFs('migrate-agentic-select');
    // Default to "no agents detected" — the few tests that exercise an enabled
    // flow override this with their own agent list.
    mockDetect.mockResolvedValue([]);
    setTty(true);
  });

  afterEach(() => {
    tempFs.cleanup();
  });

  afterAll(() => {
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      writable: true,
      value: originalStdinTty,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      writable: true,
      value: originalStdoutTty,
    });
  });

  it('skips everything when running inside another AI agent (native detection)', async () => {
    mockIsAiAgent.mockReturnValue(true);
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result).toEqual({ kind: 'inside-agent' });
    expect(mockDetect).not.toHaveBeenCalled();
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(mockOutputLog).toHaveBeenCalledTimes(1);
    expect(mockOutputLog.mock.calls[0][0].title).not.toMatch(/explicit/i);
  });

  it.each([
    ['--agentic=true', true],
    ['--agentic=<id>', 'claude-code'],
  ])(
    'notes the explicit %s flag is ignored when inside an outer AI agent',
    async (_label, agentic) => {
      mockIsAiAgent.mockReturnValue(true);
      const result = await resolveAgentic({
        agentic,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result).toEqual({ kind: 'inside-agent' });
      expect(mockOutputLog).toHaveBeenCalledTimes(1);
      expect(mockOutputLog.mock.calls[0][0].title).toMatch(
        /explicit --agentic flag is ignored/i
      );
    }
  );

  it('returns disabled when --agentic=false, without detection or prompts', async () => {
    const result = await resolveAgentic({
      agentic: false,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result).toEqual({ kind: 'disabled' });
    expect(mockDetect).not.toHaveBeenCalled();
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('returns disabled silently when --agentic is undefined and no prompt migrations are queued', async () => {
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{}, {}],
    });
    expect(result.kind).toBe('disabled');
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('fires the up-front prompt when --agentic is undefined and prompt migrations are queued', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    mockPrompt.mockResolvedValueOnce('no-once');
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('disabled');
  });

  it('skips the up-front prompt when --agentic is undefined and no agents are installed', async () => {
    mockDetect.mockResolvedValue([]);
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result.kind).toBe('disabled');
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('enables the agentic flow when the up-front prompt is accepted', async () => {
    tempFs.createFileSync('nx.json', '{}\n');
    mockPrompt.mockResolvedValueOnce('yes-once');
    mockDetect.mockResolvedValue([detected('claude-code')]);
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'claude-code' },
    });
    // "just this time" persists nothing.
    expect(await tempFs.readFile('nx.json')).toBe('{}\n');
  });

  it('renders the up-front prompt as a select with 4 folded choices when one agent is installed', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    mockPrompt.mockResolvedValueOnce('no-once');
    await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'a.md' }, { prompt: 'b.md' }, {}],
    });
    const call = mockPrompt.mock.calls[0][0];
    expect(call.message).toBe('Enable the agentic flow?');
    expect(call.options.map((c: any) => c.value)).toEqual([
      'yes-once',
      'yes-flex',
      'no-once',
      'no-never',
    ]);
    expect(call.options[0].hint).toBe(
      'Apply 2 prompt migrations and validate generator output with an AI agent'
    );
  });

  it("carries each choice's description as its own hint", async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    mockPrompt.mockResolvedValueOnce('no-once');
    await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'a.md' }],
    });
    const call = mockPrompt.mock.calls[0][0];
    const skipChoice = call.options.find((c: any) => c.value === 'no-once');
    expect(skipChoice.hint).toContain(
      'Skip prompts and run generators without AI validation'
    );
    expect(call.options.every((c: any) => !!c.hint)).toBe(true);
  });

  it('adds the "pin the agent" choice when multiple agents are installed', async () => {
    mockDetect.mockResolvedValue([detected('claude-code'), detected('codex')]);
    mockPrompt.mockResolvedValueOnce('no-once');
    await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'a.md' }],
    });
    const call = mockPrompt.mock.calls[0][0];
    expect(call.options.map((c: any) => c.value)).toEqual([
      'yes-once',
      'yes-flex',
      'yes-pin',
      'no-once',
      'no-never',
    ]);
  });

  it('singularizes the apply hint when only one prompt migration is queued', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    mockPrompt.mockResolvedValueOnce('no-once');
    await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'only.md' }],
    });
    const call = mockPrompt.mock.calls[0][0];
    expect(call.options[0].hint).toBe(
      'Apply 1 prompt migration and validate generator output with an AI agent'
    );
  });

  describe('persisting the up-front prompt decision to nx.json', () => {
    it('does not persist for "Yes, just this time" or "No, just this time"', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('no-once');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result.kind).toBe('disabled');
      expect(await tempFs.readFile('nx.json')).toBe('{}\n');
    });

    it('persists `false` for "No, never"', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('no-never');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result.kind).toBe('disabled');
      expect(parseJson(await tempFs.readFile('nx.json'))).toMatchObject({
        migrate: { agentic: false },
      });
    });

    it('persists `true` for "Yes, always" (flexible agent)', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('yes-flex');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result).toMatchObject({
        kind: 'enabled',
        selectedAgent: { id: 'claude-code' },
      });
      expect(parseJson(await tempFs.readFile('nx.json'))).toMatchObject({
        migrate: { agentic: true },
      });
    });

    it('persists the selected agent id for "Yes, always with the same agent"', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([
        detected('claude-code'),
        detected('codex'),
      ]);
      // First prompt: the folded enable choice. Second: the agent picker.
      mockPrompt
        .mockResolvedValueOnce('yes-pin')
        .mockResolvedValueOnce('codex');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result).toMatchObject({
        kind: 'enabled',
        selectedAgent: { id: 'codex' },
      });
      expect(parseJson(await tempFs.readFile('nx.json'))).toMatchObject({
        migrate: { agentic: 'codex' },
      });
    });

    it('preserves existing migrate config and comments when persisting', async () => {
      tempFs.createFileSync(
        'nx.json',
        [
          '{',
          '  // keep me',
          '  "migrate": { "createCommits": true }',
          '}',
          '',
        ].join('\n')
      );
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('yes-flex');
      await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      const written = await tempFs.readFile('nx.json');
      expect(written).toContain('// keep me');
      expect(parseJson(written)).toMatchObject({
        migrate: { createCommits: true, agentic: true },
      });
    });

    it('warns and continues when saving to nx.json fails', async () => {
      // A directory at the nx.json path makes the read/write throw.
      tempFs.createDirSync('nx.json');
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('yes-flex');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      // The migration still proceeds; the failed save only warns.
      expect(result).toMatchObject({
        kind: 'enabled',
        selectedAgent: { id: 'claude-code' },
      });
      expect(
        mockOutputWarn.mock.calls.some((c) =>
          /Could not save your agentic choice to nx.json/i.test(c[0].title)
        )
      ).toBe(true);
    });

    it('warns when there is no nx.json to save to', async () => {
      // TempFs starts empty, so the workspace root has no nx.json.
      mockDetect.mockResolvedValue([detected('claude-code')]);
      mockPrompt.mockResolvedValueOnce('yes-flex');
      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result).toMatchObject({
        kind: 'enabled',
        selectedAgent: { id: 'claude-code' },
      });
      expect(
        mockOutputWarn.mock.calls.some((c) =>
          /no nx.json found/i.test(c[0].title)
        )
      ).toBe(true);
    });

    it('does not persist when the agentic flow is requested explicitly via the flag', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([detected('claude-code')]);
      const result = await resolveAgentic({
        agentic: true,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result.kind).toBe('enabled');
      expect(mockPrompt).not.toHaveBeenCalled();
      expect(await tempFs.readFile('nx.json')).toBe('{}\n');
    });
  });

  it('uses the single detected agent without firing a picker', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    const result = await resolveAgentic({
      agentic: true,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'claude-code' },
    });
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('fires the picker when multiple agents are detected', async () => {
    mockDetect.mockResolvedValue([detected('claude-code'), detected('codex')]);
    mockPrompt.mockResolvedValueOnce('codex');
    const result = await resolveAgentic({
      agentic: true,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'codex' },
    });
  });

  it('uses the explicit agent id when it is installed', async () => {
    mockDetect.mockResolvedValue([
      detected('claude-code'),
      detected('opencode'),
    ]);
    const result = await resolveAgentic({
      agentic: 'opencode',
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'opencode' },
    });
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('warns and falls back to the picker when --agentic=<id> is set but that agent is not installed (others present)', async () => {
    mockDetect.mockResolvedValue([detected('claude-code'), detected('codex')]);
    mockPrompt.mockResolvedValueOnce('codex');
    const result = await resolveAgentic({
      agentic: 'opencode',
      migrations: [{ prompt: 'x.md' }],
    });
    // The picker fires over the installed agents instead of aborting.
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'codex' },
    });
    expect(mockOutputError).not.toHaveBeenCalled();
    expect(mockOutputWarn).toHaveBeenCalled();
    expect(mockOutputWarn.mock.calls[0][0].title).toMatch(
      /requested agent "opencode" is not installed/i
    );
  });

  it('warns and auto-uses the only installed agent when --agentic=<id> is set but that agent is not installed', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    const result = await resolveAgentic({
      agentic: 'opencode',
      migrations: [{ prompt: 'x.md' }],
    });
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      kind: 'enabled',
      selectedAgent: { id: 'claude-code' },
    });
    expect(mockOutputError).not.toHaveBeenCalled();
    expect(mockOutputWarn).toHaveBeenCalled();
    expect(mockOutputWarn.mock.calls[0][0].title).toMatch(
      /requested agent "opencode" is not installed/i
    );
  });

  describe('checking agent identity after opt-in', () => {
    const rejectedLine =
      '  - /usr/local/bin/copilot cannot be launched as copilot: `--version` printed "copilot version: v1.34.1"';

    beforeEach(() => {
      mockConfirm.mockImplementation(async (_definition, agent) =>
        agent.id === 'copilot'
          ? {
              kind: 'rejected',
              binaries: [
                {
                  binary: agent.binary,
                  reason: '`--version` printed "copilot version: v1.34.1"',
                },
              ],
            }
          : { kind: 'confirmed', agent }
      );
    });

    it('runs no identity check when the up-front prompt is declined', async () => {
      mockDetect.mockResolvedValue([detected('copilot')]);
      mockPrompt.mockResolvedValueOnce('no-once');

      await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });

      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it('continues without the agentic flow, saving nothing, when the up-front prompt is accepted and no agent is usable', async () => {
      tempFs.createFileSync('nx.json', '{}\n');
      mockDetect.mockResolvedValue([detected('copilot')]);
      mockPrompt.mockResolvedValueOnce('yes-flex');

      const result = await resolveAgentic({
        agentic: undefined,
        migrations: [{ prompt: 'x.md' }],
      });

      expect(result).toEqual({ kind: 'disabled' });
      expect(await tempFs.readFile('nx.json')).toBe('{}\n');
      expect(mockOutputWarn.mock.calls[0][0]).toMatchObject({
        title: expect.stringMatching(/^Continuing without the agentic flow/),
        bodyLines: expect.arrayContaining([rejectedLine]),
      });
    });

    it('keeps the error, naming the unusable binary, when an explicit --agentic leaves no usable agent', async () => {
      mockDetect.mockResolvedValue([detected('copilot')]);

      await expect(
        resolveAgentic({ agentic: true, migrations: [{ prompt: 'x.md' }] })
      ).rejects.toThrow(/No installed AI agent/);
      expect(mockOutputError.mock.calls[0][0]).toMatchObject({
        title: expect.stringMatching(/no installed AI agent could be used/),
        bodyLines: expect.arrayContaining([rejectedLine]),
      });
    });

    it('names the unusable binary when --agentic=<id> requested it, then uses the installed agent', async () => {
      mockDetect.mockResolvedValue([
        detected('claude-code'),
        detected('copilot'),
      ]);

      const result = await resolveAgentic({
        agentic: 'copilot',
        migrations: [{ prompt: 'x.md' }],
      });

      expect(result).toMatchObject({
        kind: 'enabled',
        selectedAgent: { id: 'claude-code' },
      });
      expect(mockOutputWarn).toHaveBeenCalledTimes(1);
      expect(mockOutputWarn.mock.calls[0][0]).toMatchObject({
        title:
          'The requested agent "copilot" could not be used; using the installed agent(s) instead.',
        bodyLines: expect.arrayContaining([rejectedLine]),
      });
    });

    it.each([
      [
        'warns about a binary of the agent',
        false,
        [
          [
            {
              title: 'opencode could not be used.',
              bodyLines: [
                '  - /usr/local/bin/opencode cannot be launched as opencode: update OpenCode',
              ],
            },
          ],
        ],
      ],
      ['stays quiet about another product', true, []],
    ])(
      '%s it skips while another agent runs',
      async (_label, anotherProduct, warnings) => {
        mockConfirm.mockImplementation(async (_definition, agent) =>
          agent.id === 'opencode'
            ? {
                kind: 'rejected',
                binaries: [
                  {
                    binary: agent.binary,
                    reason: 'update OpenCode',
                    anotherProduct,
                  },
                ],
              }
            : { kind: 'confirmed', agent }
        );
        mockDetect.mockResolvedValue([
          detected('claude-code'),
          detected('opencode'),
        ]);

        const result = await resolveAgentic({
          agentic: true,
          migrations: [{ prompt: 'x.md' }],
        });

        expect(result).toMatchObject({
          kind: 'enabled',
          selectedAgent: { id: 'claude-code' },
        });
        expect(mockOutputWarn.mock.calls).toEqual(warnings);
      }
    );

    it.each([
      [
        'claude-code',
        [
          [
            {
              title: 'Launching Claude Code without checking its release.',
              bodyLines: [
                '  - /usr/local/bin/claude-code: `--version` printed "dev", which has no version nx can read; nx needs Claude Code 1.0.49 or later',
              ],
            },
          ],
        ],
      ],
      ['codex', []],
    ])(
      'warns about an unchecked release only when the user picks it (picked %s)',
      async (picked, warnings) => {
        mockConfirm.mockImplementation(async (_definition, agent) => ({
          kind: 'confirmed',
          agent,
          versionWarning:
            agent.id === 'claude-code'
              ? '`--version` printed "dev", which has no version nx can read; nx needs Claude Code 1.0.49 or later'
              : undefined,
        }));
        mockDetect.mockResolvedValue([
          detected('claude-code'),
          detected('codex'),
        ]);
        mockPrompt.mockResolvedValueOnce(picked);

        const result = await resolveAgentic({
          agentic: true,
          migrations: [{ prompt: 'x.md' }],
        });

        expect(result).toMatchObject({
          kind: 'enabled',
          selectedAgent: { id: picked },
        });
        expect(mockOutputWarn.mock.calls).toEqual(warnings);
      }
    );

    it('checks only the requested agent when it is usable', async () => {
      mockDetect.mockResolvedValue([
        detected('claude-code'),
        detected('copilot'),
      ]);

      await resolveAgentic({
        agentic: 'claude-code',
        migrations: [{ prompt: 'x.md' }],
      });

      expect(mockConfirm.mock.calls.map(([, agent]) => agent.id)).toEqual([
        'claude-code',
      ]);
    });
  });

  it('errors when --agentic=<id> is set and NO agents are installed', async () => {
    mockDetect.mockResolvedValue([]);
    await expect(
      resolveAgentic({
        agentic: 'opencode',
        migrations: [{ prompt: 'x.md' }],
      })
    ).rejects.toThrow(/No installed AI agent/);
    expect(mockPrompt).not.toHaveBeenCalled();
    const errArg = mockOutputError.mock.calls[0][0];
    expect(errArg.title).toMatch(/no supported AI agent is installed/i);
    expect(errArg.bodyLines.join('\n')).toMatch(
      /install one of the supported agents/i
    );
  });

  it('aborts when agentic is enabled but no agents are installed', async () => {
    mockDetect.mockResolvedValue([]);
    await expect(
      resolveAgentic({
        agentic: true,
        migrations: [{ prompt: 'x.md' }],
      })
    ).rejects.toThrow(/No installed AI agent/);
  });

  it.each([
    ['--agentic=true', true],
    ['--agentic=<id>', 'claude-code'],
  ])(
    'warns and runs without the agentic flow when %s is passed in a non-TTY environment',
    async (_label, agentic) => {
      setTty(false);
      mockDetect.mockResolvedValue([detected('claude-code')]);
      const result = await resolveAgentic({
        agentic,
        migrations: [{ prompt: 'x.md' }],
      });
      expect(result).toEqual({ kind: 'disabled' });
      expect(mockPrompt).not.toHaveBeenCalled();
      expect(mockDetect).not.toHaveBeenCalled();
      expect(mockOutputWarn).toHaveBeenCalled();
      expect(mockOutputWarn.mock.calls[0][0].title).toMatch(
        /needs an interactive terminal/i
      );
    }
  );

  it('resolves silently to disabled when --agentic is undefined in a non-TTY environment', async () => {
    setTty(false);
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
    });
    expect(result.kind).toBe('disabled');
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it.each([
    ['--agentic=true', true],
    ['--agentic=<id>', 'claude-code'],
  ])(
    'warns and runs without the agentic flow when %s is combined with --no-interactive in a TTY',
    async (_label, agentic) => {
      mockDetect.mockResolvedValue([detected('claude-code')]);
      const result = await resolveAgentic({
        agentic,
        migrations: [{ prompt: 'x.md' }],
        interactive: false,
      });
      expect(result).toEqual({ kind: 'disabled' });
      expect(mockPrompt).not.toHaveBeenCalled();
      expect(mockDetect).not.toHaveBeenCalled();
      expect(mockOutputWarn).toHaveBeenCalled();
      expect(mockOutputWarn.mock.calls[0][0].title).toMatch(
        /needs an interactive terminal/i
      );
    }
  );

  it('skips the up-front prompt when --no-interactive is passed in a TTY', async () => {
    mockDetect.mockResolvedValue([detected('claude-code')]);
    const result = await resolveAgentic({
      agentic: undefined,
      migrations: [{ prompt: 'x.md' }],
      interactive: false,
    });
    expect(result.kind).toBe('disabled');
    expect(mockPrompt).not.toHaveBeenCalled();
    expect(mockDetect).not.toHaveBeenCalled();
  });
});
