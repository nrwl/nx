import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  getNxCloudLoginRequired,
  getNxCloudLoginRequiredMessage,
} from './nx-cloud';

describe('Nx Cloud login required', () => {
  const originalNxCloudApi = process.env.NX_CLOUD_API;
  const originalNrwlApi = process.env.NRWL_API;
  let tmpDir: string;

  beforeEach(() => {
    delete process.env.NX_CLOUD_API;
    delete process.env.NRWL_API;
    tmpDir = mkdtempSync(join(tmpdir(), 'cnw-cloud-'));
  });

  afterEach(() => {
    restoreEnv('NX_CLOUD_API', originalNxCloudApi);
    restoreEnv('NRWL_API', originalNrwlApi);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('getNxCloudLoginRequired', () => {
    it('should use the url of an NX_CLOUD_LOGIN_REQUIRED error', () => {
      const error = Object.assign(new Error('login'), {
        code: 'NX_CLOUD_LOGIN_REQUIRED',
        nxCloudUrl: 'https://eu.nx.app',
      });
      expect(getNxCloudLoginRequired(error, tmpDir)).toEqual({
        nxCloudUrl: 'https://eu.nx.app',
        reason: 'login-required',
      });
    });

    it('should use the url of an NX_CLOUD_CLIENT_UNAVAILABLE error', () => {
      const error = Object.assign(new Error('unavailable'), {
        code: 'NX_CLOUD_CLIENT_UNAVAILABLE',
        nxCloudUrl: 'https://snapshot.nx.app',
      });
      expect(getNxCloudLoginRequired(error, tmpDir)).toEqual({
        nxCloudUrl: 'https://snapshot.nx.app',
        reason: 'client-unavailable',
        detail: undefined,
      });
    });

    it('should normalize NX_CLOUD_API for a 401 status', () => {
      process.env.NX_CLOUD_API = 'eu.nx.app/api/';
      expect(getNxCloudLoginRequired({ status: 401 }, tmpDir)).toEqual({
        nxCloudUrl: 'https://eu.nx.app',
        reason: 'login-required',
      });
    });

    it('should normalize NX_CLOUD_API for a 401 response status', () => {
      process.env.NX_CLOUD_API = 'eu.nx.app/api/';
      expect(
        getNxCloudLoginRequired({ response: { status: 401 } }, tmpDir)
      ).toEqual({ nxCloudUrl: 'https://eu.nx.app', reason: 'login-required' });
    });

    it('should read nxCloudUrl from nx.json for a 401 when no env is set', () => {
      writeFileSync(
        join(tmpDir, 'nx.json'),
        JSON.stringify({ nxCloudUrl: 'https://cloud.example.com/' })
      );
      expect(getNxCloudLoginRequired({ status: 401 }, tmpDir)).toEqual({
        nxCloudUrl: 'https://cloud.example.com',
        reason: 'login-required',
      });
    });

    it('should fall back to https://cloud.nx.app for a 401', () => {
      expect(getNxCloudLoginRequired({ status: 401 }, tmpDir)).toEqual({
        nxCloudUrl: 'https://cloud.nx.app',
        reason: 'login-required',
      });
    });

    it('should not recognise other errors', () => {
      expect(getNxCloudLoginRequired({ status: 500 }, tmpDir)).toBeNull();
      expect(
        getNxCloudLoginRequired({ response: { status: 500 } }, tmpDir)
      ).toBeNull();
      expect(getNxCloudLoginRequired(new Error('boom'), tmpDir)).toBeNull();
      expect(getNxCloudLoginRequired(undefined, tmpDir)).toBeNull();
    });
  });

  it('should keep what nx printed for a client it could not load', () => {
    const error = Object.assign(new Error('unavailable'), {
      code: 'NX_CLOUD_CLIENT_UNAVAILABLE',
      nxCloudUrl: 'https://snapshot.nx.app',
      title: 't',
      bodyLines: ['  getaddrinfo ENOTFOUND snapshot.nx.app'],
    });
    const loginRequired = getNxCloudLoginRequired(error, tmpDir)!;

    expect(
      getNxCloudLoginRequiredMessage(loginRequired, 'myworkspace').bodyLines
    ).toEqual([
      'From the workspace (cd myworkspace):',
      '',
      '  getaddrinfo ENOTFOUND snapshot.nx.app',
    ]);
  });

  describe('getNxCloudLoginRequiredMessage', () => {
    it('should prefix the connect command with NX_CLOUD_API when the env sets the url', () => {
      process.env.NX_CLOUD_API = 'https://eu.nx.app';
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://eu.nx.app', reason: 'login-required' },
        'myworkspace'
      );
      expect(bodyLines).toContain(
        '  NX_CLOUD_API=https://eu.nx.app npx nx@latest connect'
      );
    });

    it('should prefix the connect command when NRWL_API sets the url', () => {
      process.env.NRWL_API = 'https://eu.nx.app';
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://eu.nx.app', reason: 'login-required' },
        'myworkspace'
      );
      expect(bodyLines).toContain(
        '  NX_CLOUD_API=https://eu.nx.app npx nx@latest connect'
      );
    });

    it('should repeat the env url as given', () => {
      process.env.NX_CLOUD_API = 'https://eu.nx.app/api';
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://eu.nx.app', reason: 'login-required' },
        'myworkspace'
      );
      expect(bodyLines).toContain(
        '  NX_CLOUD_API=https://eu.nx.app/api npx nx@latest connect'
      );
    });

    it('should leave out cd when the workspace is the current directory', () => {
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://eu.nx.app', reason: 'login-required' },
        ''
      );
      expect(bodyLines.join('\n')).not.toContain('cd ');
    });

    it('should not prefix the connect command when no env sets the url', () => {
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://cloud.example.com', reason: 'login-required' },
        'myworkspace'
      );
      expect(bodyLines).toContain('  npx nx@latest connect');
      expect(bodyLines.join('\n')).not.toContain('NX_CLOUD_API=');
    });

    it('should include the cd, login and personal access token steps', () => {
      const { bodyLines } = getNxCloudLoginRequiredMessage(
        { nxCloudUrl: 'https://cloud.example.com', reason: 'login-required' },
        'myworkspace'
      );
      expect(bodyLines).toContain('  cd myworkspace');
      expect(bodyLines).toContain(
        '  npx nx@latest login https://cloud.example.com'
      );
      expect(bodyLines.join('\n')).toContain(
        'https://cloud.example.com/profile/tokens'
      );
      expect(bodyLines).toContain(
        '  npx nx-cloud configure --personal-access-token=<PAT> --nx-cloud-url=https://cloud.example.com'
      );
    });

    it('should ask to retry the connect, not to log in, when the client is unavailable', () => {
      const { title, bodyLines } = getNxCloudLoginRequiredMessage(
        {
          nxCloudUrl: 'https://cloud.example.com',
          reason: 'client-unavailable',
        },
        'myworkspace'
      );
      expect(title).toContain("couldn't load the Nx Cloud client");
      expect(bodyLines).toContain('  cd myworkspace');
      expect(bodyLines).toContain('  npx nx@latest connect');
      expect(bodyLines.join('\n')).not.toContain('nx@latest login');
    });
  });
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
