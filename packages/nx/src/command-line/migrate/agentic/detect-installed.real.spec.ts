// Kept apart from detect-installed.spec.ts, which mocks `which` and the
// filesystem: these cases run real stand-in binaries.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { AGENT_DEFINITIONS } from './definitions';
import { confirmAgentIdentity } from './detect-installed';
import type { DetectedInstalledAgent } from './types';

const copilot = AGENT_DEFINITIONS.find((d) => d.id === 'copilot')!;
const opencode = AGENT_DEFINITIONS.find((d) => d.id === 'opencode')!;
const grok = AGENT_DEFINITIONS.find((d) => d.id === 'grok')!;

const GITHUB = '#!/bin/sh\necho "GitHub Copilot CLI 1.0.114."\n';
const AWS = '#!/bin/sh\necho "copilot version: v1.34.1"\n';
const AWS_REASON = '`--version` printed "copilot version: v1.34.1"';

// A killed process stays a zombie until its parent reaps it, and a container
// whose init process doesn't reap leaves it there. Linux shows that in /proc.
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
    // The state follows the command name, which can contain spaces and parentheses.
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    // No /proc on macOS, where launchd reaps orphans.
    return true;
  }
}

// The stand-ins are shell scripts.
describe.skipIf(process.platform === 'win32')(
  'confirmAgentIdentity with real binaries',
  () => {
    const originalPath = process.env.PATH;
    const originalHome = process.env.HOME;
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'nx-agent-identity-'));
      process.env.HOME = join(root, 'home');
    });

    afterEach(() => {
      process.env.PATH = originalPath;
      process.env.HOME = originalHome;
      delete process.env.HUNG_CHILD_PID_FILE;
      rmSync(root, { recursive: true, force: true });
    });

    function standIn(dir: string, script: string, name = 'copilot'): string {
      mkdirSync(join(root, dir), { recursive: true });
      const binary = join(root, dir, name);
      writeFileSync(binary, script, { mode: 0o755 });
      return binary;
    }

    // Only the stand-ins' directories, so an agent installed on the machine
    // can't become a candidate. An empty PATH would search the current directory.
    function putOnPath(...binaries: string[]): void {
      process.env.PATH = binaries.map(dirname).join(delimiter) || root;
    }

    // Detection matches by name, so it hands over the first binary found.
    function detectedAt(
      binary: string,
      definition = copilot
    ): DetectedInstalledAgent {
      return {
        id: definition.id,
        displayName: definition.displayName,
        binary,
        source: 'path',
      };
    }

    it.each([
      ['prints another product version', AWS],
      ['cannot start', '#!/nonexistent/interpreter\n'],
    ])(
      'keeps searching PATH past a copilot that %s',
      async (_label, script) => {
        const other = standIn('other', script);
        const github = standIn('github', GITHUB);
        putOnPath(other, github);

        const identity = await confirmAgentIdentity(copilot, detectedAt(other));

        expect(identity).toEqual({
          kind: 'confirmed',
          agent: detectedAt(github),
        });
      }
    );

    it.each([
      ['on PATH', 'aws', true],
      ['at the well-known path', join('home', '.local', 'bin'), false],
    ])(
      'rejects a non-GitHub copilot %s and says why',
      async (_label, dir, onPath) => {
        const aws = standIn(dir, AWS);
        putOnPath(...(onPath ? [aws] : []));

        const identity = await confirmAgentIdentity(copilot, detectedAt(aws));

        expect(identity).toEqual({
          kind: 'rejected',
          binaries: [{ binary: aws, reason: AWS_REASON, anotherProduct: true }],
        });
      }
    );

    describe('opencode', () => {
      // Both add well-known paths outside the stand-ins.
      beforeEach(() => {
        vi.stubEnv('OPENCODE_INSTALL_DIR', undefined);
        vi.stubEnv('XDG_BIN_DIR', undefined);
      });

      afterEach(() => vi.unstubAllEnvs());

      it.each([
        [
          'has no version to pick the launch arguments by',
          'local',
          '`--version` printed "local", which has no version to tell OpenCode 1 from OpenCode 2, and nx launches them differently; install an OpenCode release, 0.6.4 or later',
        ],
        [
          'is a prerelease',
          'opencode v0.0.0-beta-19507',
          "OpenCode 0.0.0-beta-19507 is not a stable release, so Nx can't tell whether it sends its starting prompt; install a stable release of OpenCode, 2.0.19 or later",
        ],
        [
          'carries no version',
          'opencode vlocal',
          "OpenCode local is not a stable release, so Nx can't tell whether it sends its starting prompt; install a stable release of OpenCode, 2.0.19 or later",
        ],
      ])(
        'rejects an opencode whose `--version` output %s and says why',
        async (_label, printed, reason) => {
          const binary = standIn(
            'opencode',
            `#!/bin/sh\necho "${printed}"\n`,
            'opencode'
          );
          putOnPath(binary);

          const identity = await confirmAgentIdentity(
            opencode,
            detectedAt(binary, opencode)
          );

          expect(identity).toEqual({
            kind: 'rejected',
            binaries: [{ binary, reason, anotherProduct: false }],
          });
        }
      );
    });

    describe('grok', () => {
      // Adds a well-known path outside the stand-ins.
      beforeEach(() => vi.stubEnv('GROK_HOME', undefined));

      afterEach(() => vi.unstubAllEnvs());

      it('marks a grok that prints only a version as another product', async () => {
        const binary = standIn('grok', '#!/bin/sh\necho "2.1.0"\n', 'grok');
        putOnPath(binary);

        const identity = await confirmAgentIdentity(
          grok,
          detectedAt(binary, grok)
        );

        expect(identity).toEqual({
          kind: 'rejected',
          binaries: [
            {
              binary,
              reason: '`--version` printed "2.1.0"',
              anotherProduct: true,
            },
          ],
        });
      });
    });

    describe('minimum releases', () => {
      // Each adds a well-known path outside the stand-ins.
      beforeEach(() => {
        vi.stubEnv('OPENCODE_INSTALL_DIR', undefined);
        vi.stubEnv('XDG_BIN_DIR', undefined);
        vi.stubEnv('GROK_HOME', undefined);
      });

      afterEach(() => vi.unstubAllEnvs());

      function confirmPrinting(id: string, printed: string) {
        const definition = AGENT_DEFINITIONS.find((d) => d.id === id)!;
        const name = definition.binaryNames[0];
        const binary = standIn(
          join(id, printed.replace(/\W+/g, '-')),
          `#!/bin/sh\necho "${printed}"\n`,
          name
        );
        putOnPath(binary);
        return {
          binary,
          detected: detectedAt(binary, definition),
          identity: confirmAgentIdentity(
            definition,
            detectedAt(binary, definition)
          ),
        };
      }

      // Each agent's `--version` output at its minimum, then one release earlier.
      it.each([
        [
          'Claude Code',
          'claude-code',
          '1.0.49 (Claude Code)',
          '1.0.48 (Claude Code)',
          'Claude Code 1.0.48 is installed. nx needs Claude Code 1.0.49 or later; update Claude Code',
          {},
        ],
        [
          'OpenAI Codex',
          'codex',
          'codex-cli 0.53.0',
          'codex-cli 0.52.0',
          'OpenAI Codex 0.52.0 is installed. nx needs OpenAI Codex 0.53.0 or later; update OpenAI Codex',
          {},
        ],
        [
          'OpenCode 1',
          'opencode',
          '0.6.4',
          '0.6.3',
          'OpenCode 0.6.3 is installed. nx needs OpenCode 0.6.4 or later; update OpenCode',
          { opencodeMajor: 1 },
        ],
        [
          'OpenCode 2',
          'opencode',
          'opencode v2.0.19',
          'opencode v2.0.18',
          'OpenCode 2.0.18 is installed. nx needs OpenCode 2.0.19 or later; update OpenCode',
          { opencodeMajor: 2 },
        ],
        [
          'GitHub Copilot CLI',
          'copilot',
          "GitHub Copilot CLI 1.0.76.\nRun 'copilot update' to check for updates.",
          "GitHub Copilot CLI 1.0.75.\nRun 'copilot update' to check for updates.",
          'GitHub Copilot CLI 1.0.75 is installed. nx needs GitHub Copilot CLI 1.0.76 or later; update GitHub Copilot CLI',
          {},
        ],
        [
          'Antigravity CLI',
          'antigravity',
          '1.5.0',
          '1.4.12',
          'Antigravity CLI 1.4.12 is installed. nx needs Antigravity CLI 1.5.0 or later; update Antigravity CLI',
          {},
        ],
        [
          'Grok Build',
          'grok',
          'grok 2.0.5 (d7d7ffad0170, public 1.0.96) [unified]',
          'grok 1.0.96 (abc1234) [stable]',
          'Grok Build 1.0.96 is installed. nx needs Grok Build 2.0.5 or later; run `grok update --channel unified`',
          {},
        ],
      ])(
        'launches %s at its minimum release and rejects the one before',
        async (_label, id, atMinimum, below, reason, details) => {
          const launched = confirmPrinting(id, atMinimum);
          expect(await launched.identity).toEqual({
            kind: 'confirmed',
            agent: { ...launched.detected, ...details },
          });

          const rejected = confirmPrinting(id, below);
          expect(await rejected.identity).toEqual({
            kind: 'rejected',
            binaries: [
              { binary: rejected.binary, reason, anotherProduct: false },
            ],
          });
        }
      );

      it.each([
        [
          'claude-code',
          'dev (Claude Code)',
          '`--version` printed "dev (Claude Code)", which has no version nx can read; nx needs Claude Code 1.0.49 or later',
        ],
        [
          'copilot',
          'GitHub Copilot CLI dev.',
          '`--version` printed "GitHub Copilot CLI dev.", which has no version nx can read; nx needs GitHub Copilot CLI 1.0.76 or later',
        ],
      ])(
        'launches %s with a warning when `--version` prints "%s"',
        async (id, printed, versionWarning) => {
          const { detected, identity } = confirmPrinting(id, printed);

          expect(await identity).toEqual({
            kind: 'confirmed',
            agent: detected,
            versionWarning,
          });
        }
      );

      it.each([
        [
          'exits non-zero',
          'echo "1.0.49 (Claude Code)"; exit 1',
          '`--version` printed "1.0.49 (Claude Code)" and exited with code 1',
        ],
        ['prints nothing', 'true', '`--version` printed nothing'],
      ])(
        'rejects a claude whose `--version` %s',
        async (_label, body, reason) => {
          const binary = standIn('claude', `#!/bin/sh\n${body}\n`, 'claude');
          putOnPath(binary);
          const claude = AGENT_DEFINITIONS.find((d) => d.id === 'claude-code')!;

          const identity = await confirmAgentIdentity(
            claude,
            detectedAt(binary, claude)
          );

          expect(identity).toEqual({
            kind: 'rejected',
            binaries: [{ binary, reason, anotherProduct: false }],
          });
        }
      );
    });

    it('stops a hung probe at its deadline, with its children, and moves on', async () => {
      const pidFile = join(root, 'hung-child.pid');
      process.env.HUNG_CHILD_PID_FILE = pidFile;
      const hung = standIn(
        'hung',
        `#!/bin/sh\ntrap '' TERM\n/bin/sleep 30 &\necho $! > "$HUNG_CHILD_PID_FILE"\nwait\n`
      );
      const github = standIn('github', GITHUB);
      putOnPath(hung, github);

      const identity = await confirmAgentIdentity(copilot, detectedAt(hung));

      expect(identity).toEqual({
        kind: 'confirmed',
        agent: detectedAt(github),
      });
      const hungChild = Number(readFileSync(pidFile, 'utf-8'));
      await vi.waitFor(() => expect(isRunning(hungChild)).toBe(false), {
        timeout: 5_000,
      });
    }, 15_000);
  }
);
