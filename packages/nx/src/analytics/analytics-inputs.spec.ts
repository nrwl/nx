const mocks = vi.hoisted(() => ({
  detectPackageManager: vi.fn(),
  getPackageManagerVersion: vi.fn(),
  getCurrentMachineId: vi.fn(),
  isCI: vi.fn(),
  handleImport: vi.fn(),
}));
// analytics-inputs.ts loads package-manager through handleImport's `require`,
// which vi.mock does not intercept.
vi.mock('../utils/handle-import', () => ({ handleImport: mocks.handleImport }));
vi.mock('../utils/machine-id-cache', () => ({
  getCurrentMachineId: mocks.getCurrentMachineId,
}));
vi.mock('../utils/is-ci', () => ({ isCI: mocks.isCI }));

import {
  type AnalyticsInputs,
  analyticsInputs,
  resolveAnalyticsInputs,
} from './analytics-inputs';

const resolved: AnalyticsInputs = {
  packageManager: { name: 'npm', version: '10.9.0' },
  machineId: 'machine',
};

describe('analytics inputs', () => {
  const userAgent = process.env.npm_config_user_agent;
  beforeEach(() => {
    delete process.env.npm_config_user_agent;
    delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
    mocks.detectPackageManager.mockReturnValue('npm');
    mocks.getPackageManagerVersion.mockReturnValue('10.9.0');
    mocks.getCurrentMachineId.mockResolvedValue('machine');
    mocks.isCI.mockReturnValue(false);
    mocks.handleImport.mockResolvedValue({
      detectPackageManager: mocks.detectPackageManager,
      getPackageManagerVersion: mocks.getPackageManagerVersion,
    });
  });
  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.FSTRACE_OUT;
    delete process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS;
    delete process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION;
    if (userAgent !== undefined) {
      process.env.npm_config_user_agent = userAgent;
    }
  });

  const startsProcesses = () =>
    mocks.getPackageManagerVersion.mock.calls.length +
    mocks.getCurrentMachineId.mock.calls.length;

  it("should use the host's inputs in a traced worker without starting processes", async () => {
    process.env.FSTRACE_OUT = '/tmp/worker.log';
    const fromHost = { ...resolved, machineId: 'from-host' };
    process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS = JSON.stringify(fromHost);

    expect(await analyticsInputs()).toEqual(fromHost);
    expect(startsProcesses()).toBe(0);
  });

  it('should have no inputs in a traced worker the host passed none to', async () => {
    process.env.FSTRACE_OUT = '/tmp/worker.log';

    expect(await analyticsInputs()).toBeNull();
    expect(startsProcesses()).toBe(0);
  });

  it('should ignore inputs passed to a process that is not traced', async () => {
    process.env.NX_PLUGIN_WORKER_ANALYTICS_INPUTS = JSON.stringify({
      ...resolved,
      machineId: 'from-host',
    });

    expect(await analyticsInputs()).toEqual(resolved);
  });

  it('should not load the package manager module for a package manager it was given', async () => {
    const packageManager = { name: 'pnpm', version: '9.9.9' };

    expect((await resolveAnalyticsInputs(packageManager)).packageManager).toBe(
      packageManager
    );
    expect(mocks.handleImport).not.toHaveBeenCalled();
  });

  it('should leave the machine id out on CI', async () => {
    mocks.isCI.mockReturnValue(true);

    expect((await resolveAnalyticsInputs()).machineId).toBeUndefined();
    expect(mocks.getCurrentMachineId).not.toHaveBeenCalled();
  });
});
