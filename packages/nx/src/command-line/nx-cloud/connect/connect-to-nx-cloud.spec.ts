import type { Mock } from 'vitest';
vi.mock('@clack/prompts', () => ({
  autocomplete: vi.fn(),
  isCancel: () => false,
}));

vi.mock('../../../utils/ab-testing', async () => ({
  ...(await vi.importActual('../../../utils/ab-testing')),
  recordStat: vi.fn(),
}));

vi.mock(
  '../../../nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud',
  async () => ({
    ...(await vi.importActual(
      '../../../nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud'
    )),
    connectToNxCloud: vi.fn(),
  })
);

vi.mock('../../../config/configuration', async () => ({
  ...(await vi.importActual('../../../config/configuration')),
  readNxJson: vi.fn(() => ({})),
}));

vi.mock('../../../utils/git-utils', async () => ({
  ...(await vi.importActual('../../../utils/git-utils')),
  getVcsRemoteInfo: vi.fn(() => null),
}));

import { autocomplete } from '@clack/prompts';
import { withEnvironmentVariables } from '../../../internal-testing-utils/with-environment';
import { connectToNxCloud } from '../../../nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud';
import { createNxCloudLoginRequiredError } from '../../../nx-cloud/utilities/nx-cloud-login-error';
import { recordStat } from '../../../utils/ab-testing';
import { output } from '../../../utils/output';
import {
  connectExistingRepoToNxCloudPrompt,
  connectToNxCloudWithPrompt,
  exitOnNxCloudLoginError,
  onlyDefaultRunnerIsUsed,
} from './connect-to-nx-cloud';

describe('connect-to-nx-cloud', () => {
  describe('onlyDefaultRunnerIsUsed', () => {
    it('should say no if tasks runner options is undefined and nxCloudAccessToken is set', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              nxCloudAccessToken: 'xxx-xx-xxx',
            })
        )
      ).toBe(false);
    });

    it('should say no if tasks runner options is undefined and nxCloudId is set', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              nxCloudId: 'xxxxxxx',
              nxCloudUrl: 'https://my-nx-cloud.app',
            })
        )
      ).toBe(false);
    });

    it('should say no if cloud access token is in env', () => {
      const defaultRunnerUsed = withEnvironmentVariables(
        {
          NX_CLOUD_ACCESS_TOKEN: 'xxx-xx-xxx',
        },
        () => onlyDefaultRunnerIsUsed({})
      );

      expect(defaultRunnerUsed).toBe(false);
    });

    it('should say yes if tasks runner options is undefined and nxCloudAccessToken/nxCloudId is not set', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () => onlyDefaultRunnerIsUsed({})
        )
      ).toBe(true);
    });

    it('should say yes if tasks runner options is set to default runner', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              tasksRunnerOptions: {
                default: {
                  runner: 'nx/tasks-runners/default',
                },
              },
            })
        )
      ).toBeTruthy();
    });

    it('should say no if tasks runner is set to a custom runner', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              tasksRunnerOptions: {
                default: {
                  runner: 'custom-runner',
                },
              },
            })
        )
      ).toBeFalsy();
    });

    it('should say yes if tasks runner has options, but no runner and not using cloud', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              tasksRunnerOptions: {
                default: {
                  options: {
                    foo: 'bar',
                  },
                },
              },
            })
        )
      ).toBeTruthy();
    });

    it('should say no if tasks runner has options, but no runner and using cloud', () => {
      expect(
        withEnvironmentVariables(
          {
            NX_CLOUD_ACCESS_TOKEN: null,
          },
          () =>
            onlyDefaultRunnerIsUsed({
              tasksRunnerOptions: {
                default: {
                  options: {
                    foo: 'bar',
                  },
                },
              },
              nxCloudAccessToken: 'xxx-xx-xxx',
            })
        )
      ).toBeFalsy();
    });
  });
});

describe('nxCloudPrompt option mapping', () => {
  const mockAutocomplete = autocomplete as unknown as Mock;

  beforeEach(() => {
    mockAutocomplete.mockReset();
  });

  // The message choices are `{ value, name }` with `name` as the display text.
  // Mapping `name` into clack's `value` made the prompt answer with the label,
  // so every caller comparison against 'skip' / 'yes' silently missed.
  it('offers the choice keys as values, not their labels', async () => {
    mockAutocomplete.mockResolvedValueOnce('skip');

    await connectExistingRepoToNxCloudPrompt('init', 'setupNxCloud', false);

    const { options, initialValue } = mockAutocomplete.mock.calls[0][0];
    expect(options.length).toBeGreaterThan(1);
    // every value is a lowercase key, never the human-readable label
    for (const option of options) {
      expect(option.value).toMatch(/^[a-z][a-z-]*$/);
      expect(option.value).not.toBe(option.label);
    }
    // the initial selection is a value too, not a label
    expect(options.map((o: { value: string }) => o.value)).toContain(
      initialValue
    );
  });

  it('returns the selected key unchanged', async () => {
    mockAutocomplete.mockImplementationOnce(
      ({ options }: { options: { value: string }[] }) =>
        options.find((o) => o.value === 'skip')?.value
    );

    await expect(
      connectExistingRepoToNxCloudPrompt('init', 'setupNxCloud', false)
    ).resolves.toBe('skip');
  });

  it('blocks a submit that matched no option', async () => {
    mockAutocomplete.mockResolvedValueOnce('skip');

    await connectExistingRepoToNxCloudPrompt('init', 'setupNxCloud', false);

    const { validate } = mockAutocomplete.mock.calls[0][0];
    expect(validate(undefined)).toEqual(expect.any(String));
    expect(validate('skip')).toBeUndefined();
  });
});

describe('exitOnNxCloudLoginError', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints the login error and exits with 1', () => {
    const error = createNxCloudLoginRequiredError(
      'https://cloud.example.com',
      'npx nx@latest connect'
    );
    const outputError = vi.spyOn(output, 'error').mockImplementation(() => {});
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    exitOnNxCloudLoginError(error);

    expect(outputError).toHaveBeenCalledWith({
      title: error.title,
      bodyLines: error.bodyLines,
    });
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('returns without printing or exiting for other errors', () => {
    const outputError = vi.spyOn(output, 'error').mockImplementation(() => {});
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    exitOnNxCloudLoginError(new Error('boom'));

    expect(outputError).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('connectToNxCloudWithPrompt', () => {
  const mockAutocomplete = autocomplete as unknown as Mock;
  const mockConnectToNxCloud = connectToNxCloud as unknown as Mock;
  const mockRecordStat = recordStat as unknown as Mock;

  beforeEach(() => {
    mockAutocomplete.mockReset();
    mockConnectToNxCloud.mockReset();
    mockRecordStat.mockReset();
    vi.stubEnv('NX_CLOUD_ACCESS_TOKEN', '');
    vi.stubEnv('NX_CLOUD_AUTH_TOKEN', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('warns and records the prompt as not using cloud when login is required', async () => {
    const error = createNxCloudLoginRequiredError(
      'https://cloud.example.com',
      'npx nx@latest connect'
    );
    mockAutocomplete.mockResolvedValueOnce('yes');
    mockConnectToNxCloud.mockRejectedValueOnce(error);
    const warn = vi.spyOn(output, 'warn').mockImplementation(() => {});

    await expect(connectToNxCloudWithPrompt('migrate')).resolves.toBe(
      undefined
    );

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ title: error.title })
    );
    expect(mockRecordStat).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'migrate',
        useCloud: false,
        meta: expect.objectContaining({ type: 'complete', nxCloudArg: 'yes' }),
      })
    );
  });

  it('rethrows errors that are not login errors', async () => {
    mockAutocomplete.mockResolvedValueOnce('yes');
    mockConnectToNxCloud.mockRejectedValueOnce(new Error('boom'));

    await expect(connectToNxCloudWithPrompt('migrate')).rejects.toThrow('boom');
  });
});
