import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execSync, spawnSync } from 'child_process';
import { detectPackageManager } from '@nx/devkit/workspace';
import { output } from '@nx/devkit/utils';
import { callUpgrade, checkStorybookInstalled } from './calling-storybook-cli';

let workspace: string;

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('@nx/devkit/workspace', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/workspace')),
  detectPackageManager: vi.fn(() => 'npm'),
  get workspaceRoot() {
    return workspace;
  },
}));

describe('callUpgrade', () => {
  function writePackageJson(json: Record<string, any>) {
    writeFileSync(join(workspace, 'package.json'), JSON.stringify(json));
  }

  function readPackageJson() {
    return JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf-8'));
  }

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'calling-storybook-cli-'));
    vi.mocked(detectPackageManager).mockReturnValue('npm');
    vi.mocked(execSync).mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('keeps @nx packages on their existing versions and reinstalls them when the storybook CLI bumps them', () => {
    writePackageJson({
      devDependencies: {
        nx: '22.7.12',
        '@nx/js': '22.7.12',
        '@nx/storybook': '22.7.12',
        storybook: '^9.0.0',
      },
    });
    let declaredAtInstall: string | undefined;
    vi.mocked(execSync)
      .mockImplementationOnce(() => {
        writePackageJson({
          devDependencies: {
            nx: '22.7.12',
            '@nx/js': '22.7.12',
            '@nx/storybook': '^23.2.1',
            storybook: '^10.0.0',
          },
        });
        return Buffer.from('');
      })
      .mockImplementationOnce(() => {
        declaredAtInstall = readPackageJson().devDependencies['@nx/storybook'];
        return Buffer.from('');
      });

    const result = callUpgrade({ autoAcceptAllPrompts: true }, 10);

    expect(result).toEqual({ success: true });
    expect(readPackageJson().devDependencies).toEqual({
      nx: '22.7.12',
      '@nx/js': '22.7.12',
      '@nx/storybook': '22.7.12',
      storybook: '^10.0.0',
    });
    expect(execSync).toHaveBeenCalledTimes(2);
    expect(execSync).toHaveBeenLastCalledWith(
      'npm install',
      expect.objectContaining({ cwd: workspace })
    );
    expect(declaredAtInstall).toBe('22.7.12');
  });

  it('restores and reinstalls @nx versions even when the storybook CLI fails', () => {
    writePackageJson({ devDependencies: { '@nx/storybook': '22.7.12' } });
    vi.mocked(execSync).mockImplementationOnce(() => {
      writePackageJson({ devDependencies: { '@nx/storybook': '^23.2.1' } });
      throw new Error('upgrade failed');
    });

    expect(callUpgrade({ autoAcceptAllPrompts: true }, 10)).toEqual({
      success: false,
    });
    expect(readPackageJson().devDependencies['@nx/storybook']).toBe('22.7.12');
    expect(execSync).toHaveBeenCalledTimes(2);
    expect(execSync).toHaveBeenLastCalledWith(
      'npm install',
      expect.objectContaining({ cwd: workspace })
    );
  });

  it('does not touch package.json or reinstall when the storybook CLI leaves @nx versions unchanged', () => {
    const original = JSON.stringify({
      devDependencies: { '@nx/storybook': '22.7.12', storybook: '^9.0.0' },
    });
    writeFileSync(join(workspace, 'package.json'), original);
    vi.mocked(execSync).mockImplementation(() => Buffer.from(''));

    const result = callUpgrade({ autoAcceptAllPrompts: true }, 10);

    expect(result).toEqual({ success: true });
    expect(readFileSync(join(workspace, 'package.json'), 'utf-8')).toBe(
      original
    );
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  // The helper remembers pnpm's answer, so each case loads a fresh copy.
  async function loadWithPnpmProbe(probe: Record<string, unknown>) {
    vi.resetModules();
    const devkit = await import('@nx/devkit/workspace');
    const childProcess = await import('child_process');
    vi.mocked(devkit.detectPackageManager).mockReturnValue('pnpm');
    vi.mocked(childProcess.spawnSync)
      .mockReset()
      .mockReturnValue(probe as any);
    vi.mocked(childProcess.execSync).mockImplementation(() => Buffer.from(''));
    writePackageJson({ devDependencies: { storybook: '^10.0.0' } });
    return { ...(await import('./calling-storybook-cli.js')), ...childProcess };
  }

  it.each([
    {
      scenario: 'pnpm asks for a package to run',
      probe: { status: 1, stdout: '', stderr: 'Missing package to run' },
      command: 'pnpm dlx --allow-build=esbuild storybook@11 upgrade --yes',
    },
    {
      scenario: 'pnpm reads the flag as a package',
      probe: {
        status: 1,
        stdout: '',
        stderr:
          "ERR_PNPM_SPEC_NOT_SUPPORTED_BY_ANY_RESOLVER  --allow-build=esbuild isn't supported by any available resolver.",
      },
      command: 'pnpm dlx storybook@11 upgrade --yes',
    },
    {
      scenario: 'the probe times out',
      probe: {
        status: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        error: new Error('spawnSync /bin/sh ETIMEDOUT'),
      },
      command: 'pnpm dlx storybook@11 upgrade --yes',
    },
    {
      scenario: 'the probe does not start',
      probe: { status: null, error: new Error('spawnSync /bin/sh ENOENT') },
      command: 'pnpm dlx storybook@11 upgrade --yes',
    },
  ])(
    'approves the esbuild build script on pnpm only when it accepts the flag ($scenario)',
    async ({ probe, command }) => {
      const { callUpgrade, execSync, spawnSync } =
        await loadWithPnpmProbe(probe);

      callUpgrade({ autoAcceptAllPrompts: true }, 11);
      callUpgrade({ autoAcceptAllPrompts: true }, 11);

      expect(execSync).toHaveBeenCalledWith(command, expect.anything());
      expect(spawnSync).toHaveBeenCalledTimes(1);
      expect(spawnSync).toHaveBeenCalledWith(
        'pnpm dlx --allow-build=esbuild',
        expect.objectContaining({ cwd: workspace, timeout: 30_000 })
      );
    }
  );

  it('tells the user to install when reinstalling the restored @nx versions fails', () => {
    const warnSpy = vi.spyOn(output, 'warn').mockImplementation(() => {});
    writePackageJson({ devDependencies: { '@nx/storybook': '22.7.12' } });
    vi.mocked(execSync)
      .mockImplementationOnce(() => {
        writePackageJson({ devDependencies: { '@nx/storybook': '^23.2.1' } });
        return Buffer.from('');
      })
      .mockImplementationOnce(() => {
        throw new Error('install failed');
      });

    expect(callUpgrade({ autoAcceptAllPrompts: true }, 10)).toEqual({
      success: true,
    });
    expect(readPackageJson().devDependencies['@nx/storybook']).toBe('22.7.12');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyLines: [expect.stringContaining('"npm install"')],
      })
    );
  });
});

describe('checkStorybookInstalled', () => {
  it('reads a package.json that has no dependencies map', () => {
    expect(
      checkStorybookInstalled({
        devDependencies: { storybook: '^10.0.0', '@nx/storybook': '22.7.12' },
      })
    ).toBeTruthy();
    expect(checkStorybookInstalled({})).toBeFalsy();
  });
});
