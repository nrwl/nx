import {
  createNxCloudClientUnavailableError,
  createNxCloudLoginRequiredError,
  getNxCloudConnectCommand,
  isNxCloudLoginError,
  normalizeNxCloudUrl,
} from './nx-cloud-login-error';

describe('nx-cloud-login-error', () => {
  const env = {
    NX_CLOUD_API: process.env.NX_CLOUD_API,
    NRWL_API: process.env.NRWL_API,
  };

  beforeEach(() => {
    delete process.env.NX_CLOUD_API;
    delete process.env.NRWL_API;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([
    ['https://eu.nx.app', 'https://eu.nx.app'],
    ['eu.nx.app', 'https://eu.nx.app'],
    ['https://eu.nx.app/', 'https://eu.nx.app'],
    ['https://eu.nx.app/api', 'https://eu.nx.app'],
    ['  http://localhost:4202/api/ ', 'http://localhost:4202'],
  ])('normalizes %j to %j as nx login does', (url, expected) => {
    expect(normalizeNxCloudUrl(url)).toBe(expected);
  });

  it('repeats the API URL from the environment, as given, in the connect command', () => {
    expect(getNxCloudConnectCommand()).toBe('npx nx@latest connect');
    process.env.NRWL_API = 'https://eu.nx.app/api';
    expect(getNxCloudConnectCommand({ generateToken: true })).toBe(
      'NX_CLOUD_API=https://eu.nx.app/api npx nx@latest connect --generate-token'
    );
  });

  it('tells the user how to log in', () => {
    const error = createNxCloudLoginRequiredError(
      'https://eu.nx.app',
      'npx nx@latest connect'
    );

    expect(error.code).toBe('NX_CLOUD_LOGIN_REQUIRED');
    expect(error.title).toBe(
      'Log in to Nx Cloud to create a workspace on https://eu.nx.app'
    );
    expect(error.bodyLines).toEqual([
      'This Nx Cloud instance creates workspaces only for logged-in users. Run:',
      '',
      '  npx nx@latest login https://eu.nx.app',
      '  npx nx@latest connect',
      '',
      'No browser? Create a personal access token at https://eu.nx.app/profile/tokens, then run:',
      '  npx nx-cloud configure --personal-access-token=<PAT> --nx-cloud-url=https://eu.nx.app',
    ]);
    expect(error.message).toContain('npx nx@latest login https://eu.nx.app');
  });

  it('names the load failure when the client did not load', () => {
    const error = createNxCloudClientUnavailableError(
      'https://eu.nx.app',
      'npx nx@latest connect',
      new Error('getaddrinfo ENOTFOUND eu.nx.app')
    );

    expect(error.bodyLines).toContain('  getaddrinfo ENOTFOUND eu.nx.app');
    expect(error.bodyLines.join('\n')).not.toContain('administrator');
  });

  it('recognizes its errors by code, across copies of nx', () => {
    const error = createNxCloudClientUnavailableError(
      'https://eu.nx.app',
      'npx nx@latest connect'
    );

    expect(isNxCloudLoginError(error)).toBe(true);
    expect(
      isNxCloudLoginError({
        code: 'NX_CLOUD_LOGIN_REQUIRED',
        title: 't',
        bodyLines: [],
      })
    ).toBe(true);
    expect(isNxCloudLoginError(new Error('401'))).toBe(false);
    expect(isNxCloudLoginError({ code: 'NX_CLOUD_LOGIN_REQUIRED' })).toBe(
      false
    );
    expect(isNxCloudLoginError(undefined)).toBe(false);
  });
});
