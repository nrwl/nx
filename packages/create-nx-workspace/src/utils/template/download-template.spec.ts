import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from 'fs';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { join } from 'path';
import { tmpdir } from 'os';
import { downloadTemplate } from './download-template';

describe('downloadTemplate', () => {
  let tmpDir: string;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), 'cnw-dl-')));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([false, true])(
    'omits starter workflows and CI monitors but keeps Nx skills (existing workflow: %s)',
    async (existing) => {
      const archive = pack();
      for (const path of [
        '.github/',
        '.github/workflows/',
        '.github/agents/',
        '.codex/agents/',
      ]) {
        archive.entry({ name: 'starter-main/' + path, type: 'directory' });
      }
      const ciFiles = [
        '.github/workflows/ci.yml',
        '.github/agents/ci-monitor-subagent.agent.md',
        '.github/prompts/monitor-ci.prompt.md',
        '.github/skills/monitor-ci/SKILL.md',
        '.codex/agents/ci-monitor-subagent.toml',
        '.cursor/agents/ci-monitor-subagent.md',
        '.gemini/commands/monitor-ci.toml',
        '.agents/skills/monitor-ci/scripts/ci-poll-decide.mjs',
        '.opencode/skills/monitor-ci/SKILL.md',
      ];
      for (const path of ciFiles) {
        archive.entry({ name: 'starter-main/' + path }, 'starter');
      }
      archive.entry(
        { name: 'starter-main/.codex/config.toml' },
        '[agents.ci-monitor-subagent]\nconfig_file = "agents/ci-monitor-subagent.toml"\n\n[mcp_servers.nx]\ncommand = "npx"\n'
      );
      const skills = [
        '.agents/skills/nx-generate/SKILL.md',
        '.github/skills/nx-generate/SKILL.md',
        '.github/skills/nx-workspace/SKILL.md',
      ];
      for (const path of skills) {
        archive.entry({ name: 'starter-main/' + path }, 'keep');
      }
      archive.finalize();
      const contents = gzipSync(await buffer(archive));
      globalThis.fetch = vi.fn(async () => new Response(contents));
      const workflows = join(tmpDir, '.github/workflows');
      const ci = join(workflows, 'ci.yml');
      if (existing) {
        mkdirSync(workflows, { recursive: true });
        writeFileSync(ci, 'original');
      }
      await downloadTemplate('nrwl/empty-template', tmpDir, true);
      expect(existsSync(workflows)).toBe(existing);
      expect(existsSync(ci)).toBe(existing);
      if (existing) expect(readFileSync(ci, 'utf8')).toBe('original');
      for (const path of ciFiles.slice(1)) {
        expect(existsSync(join(tmpDir, path))).toBe(false);
      }
      const config = readFileSync(join(tmpDir, '.codex/config.toml'), 'utf8');
      expect(config).not.toContain('ci-monitor');
      expect(config).toContain('[mcp_servers.nx]');
      for (const path of skills) {
        expect(readFileSync(join(tmpDir, path), 'utf8')).toBe('keep');
      }
    }
  );

  it('throws NETWORK_ERROR with a --preset=empty hint when github.com is unreachable', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.reject(new TypeError('fetch failed'))
    ) as any;

    await expect(
      downloadTemplate('nrwl/empty-template', join(tmpDir, 'proj'))
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: expect.stringMatching(
        /github\.com may be blocked or unreachable/
      ),
    });
    await expect(
      downloadTemplate('nrwl/empty-template', join(tmpDir, 'proj'))
    ).rejects.toMatchObject({
      message: expect.stringMatching(/--preset=empty/),
    });
  });

  it.each([403, 407, 429, 503])(
    'throws NETWORK_ERROR with the hint for HTTP %i (egress blocked by a proxy or transient failure)',
    async (status) => {
      globalThis.fetch = vi.fn(() =>
        Promise.resolve({ ok: false, status, body: null })
      ) as any;

      await expect(
        downloadTemplate('nrwl/empty-template', join(tmpDir, 'proj'))
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        message: expect.stringMatching(/--preset=empty/),
      });
    }
  );

  it('throws TEMPLATE_CLONE_FAILED without the hint for HTTP 404 (missing repo or branch)', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 404, body: null })
    ) as any;

    await expect(
      downloadTemplate('nrwl/does-not-exist-template', join(tmpDir, 'proj'))
    ).rejects.toMatchObject({
      code: 'TEMPLATE_CLONE_FAILED',
      message: expect.not.stringMatching(/--preset=empty/),
    });
  });
});
