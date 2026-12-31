import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Mock } from 'vitest';

const workspace = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  // The marker's directory is resolved from these when its module loads. An
  // empty value has to mean unset to TS and to Rust alike, or one writes the
  // marker where the other does not look.
  const dataDirectoryEnv = {
    NX_WORKSPACE_DATA_DIRECTORY: process.env.NX_WORKSPACE_DATA_DIRECTORY,
    NX_PROJECT_GRAPH_CACHE_DIRECTORY:
      process.env.NX_PROJECT_GRAPH_CACHE_DIRECTORY,
  };
  process.env.NX_WORKSPACE_DATA_DIRECTORY = '';
  delete process.env.NX_PROJECT_GRAPH_CACHE_DIRECTORY;
  return {
    root: mkdtempSync(join(tmpdir(), 'nx-enablement-')),
    dataDirectoryEnv,
    versionMismatch: false,
    mismatchChecks: 0,
  };
});
vi.mock('../../utils/workspace-root', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/workspace-root')>()),
  workspaceRoot: workspace.root,
}));
vi.mock('../is-nx-version-mismatch', () => ({
  isNxVersionMismatch: () => {
    workspace.mismatchChecks++;
    return workspace.versionMismatch;
  },
}));
const forgetDaemonEnablement = vi.hoisted(() => vi.fn());
vi.mock('../../native', async (importOriginal) => {
  const native = await importOriginal<typeof import('../../native')>();
  forgetDaemonEnablement.mockImplementation(native.forgetDaemonEnablement);
  return { ...native, forgetDaemonEnablement };
});

import { output } from '../../utils/output';
import { disableDaemonForThisProcess } from '../../native';
import { DAEMON_DIR_FOR_CURRENT_WORKSPACE } from '../tmp-dir';
import {
  DaemonEnablement,
  resetDisabledMarkerWarningForTesting,
} from './enablement';

type Scenario = {
  useDaemonProcess: unknown;
  nxDaemon: string | undefined;
  ci: boolean;
  marker: string | undefined;
  nxJson: boolean;
  versionMismatch: boolean;
};

const ENV_KEYS = ['NX_DAEMON', 'CI', 'NX_TASK_TARGET_PROJECT'] as const;
const either = [false, true];
const inDocker =
  existsSync('/.dockerenv') ||
  (existsSync('/proc/self/cgroup') &&
    readFileSync('/proc/self/cgroup', 'utf8').includes('docker'));

describe('the daemon enabled check in Rust', () => {
  const nxJsonPath = join(workspace.root, 'nx.json');
  const markerPath = join(DAEMON_DIR_FOR_CURRENT_WORKSPACE, 'disabled');
  const savedEnv: Record<string, string | undefined> = {};
  const usable: Scenario = {
    useDaemonProcess: undefined,
    nxDaemon: undefined,
    ci: false,
    marker: undefined,
    nxJson: true,
    versionMismatch: false,
  };
  let warn: Mock;

  function setEnv(key: string, value: string | undefined) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  function stage(scenario: Scenario) {
    setEnv('NX_DAEMON', scenario.nxDaemon);
    // `CI=false` wins over every other CI variable the suite runs under
    process.env.CI = String(scenario.ci);
    if (scenario.nxJson) {
      writeFileSync(nxJsonPath, '{}');
    } else {
      rmSync(nxJsonPath, { force: true });
    }
    if (scenario.marker === undefined) {
      rmSync(markerPath, { force: true });
    } else {
      writeFileSync(markerPath, scenario.marker);
    }
    workspace.versionMismatch = scenario.versionMismatch;
  }

  function* everyMix(): Generator<Scenario> {
    for (const useDaemonProcess of [undefined, null, true, false, 'false']) {
      for (const nxDaemon of [undefined, 'true', 'false', '']) {
        for (const ci of either) {
          for (const marker of [undefined, 'daemon blew up\nlog line']) {
            for (const nxJson of either) {
              for (const versionMismatch of either) {
                yield {
                  useDaemonProcess,
                  nxDaemon,
                  ci,
                  marker,
                  nxJson,
                  versionMismatch,
                };
              }
            }
          }
        }
      }
    }
  }

  function decide(decidesInRust: boolean, useDaemonProcess: unknown) {
    resetDisabledMarkerWarningForTesting();
    warn.mockClear();
    const enablement = withNxJson(decidesInRust, useDaemonProcess);
    // Rust keeps its decision past this instance
    enablement.reset();
    const enabled = enablement.enabled();
    enablement.warnIfDisabledByMarker();
    return { enabled, warnings: warn.mock.calls.map(([warning]) => warning) };
  }

  function withNxJson(decidesInRust: boolean, useDaemonProcess: unknown) {
    const enablement = new DaemonEnablement(decidesInRust);
    (enablement as unknown as { nxJson: object }).nxJson = { useDaemonProcess };
    return enablement;
  }

  function decideInRust(scenario: Scenario) {
    stage(scenario);
    return decide(true, scenario.useDaemonProcess);
  }

  beforeAll(() => {
    expect(DAEMON_DIR_FOR_CURRENT_WORKSPACE).toBe(
      join(workspace.root, '.nx', 'workspace-data', 'd')
    );
    mkdirSync(DAEMON_DIR_FOR_CURRENT_WORKSPACE, { recursive: true });
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.NX_TASK_TARGET_PROJECT;
    warn = vi.spyOn(output, 'warn').mockImplementation(() => {}) as Mock;
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      setEnv(key, savedEnv[key]);
    }
    for (const [key, value] of Object.entries(workspace.dataDirectoryEnv)) {
      setEnv(key, value);
    }
    vi.restoreAllMocks();
    rmSync(workspace.root, { recursive: true, force: true });
  });

  it('should decide as the TS check does for every mix of its inputs', () => {
    let compared = 0;
    for (const scenario of everyMix()) {
      stage(scenario);
      const inTs = decide(false, scenario.useDaemonProcess);
      const inRust = decide(true, scenario.useDaemonProcess);
      expect(inRust, JSON.stringify(scenario)).toEqual(inTs);
      compared++;
    }
    expect(compared).toBe(320);
  });

  it('should let NX_DAEMON=true override CI, docker and the marker', () => {
    const decision = decideInRust({
      ...usable,
      nxDaemon: 'true',
      ci: true,
      marker: 'daemon blew up',
    });

    expect(decision).toEqual({ enabled: true, warnings: [] });
  });

  it.each<[string, Partial<Scenario>]>([
    ['another nx version is installed', { versionMismatch: true }],
    ['the workspace has no nx.json', { nxJson: false }],
  ])('should keep the daemon off when %s', (_, unusable) => {
    const decision = decideInRust({ ...usable, nxDaemon: 'true', ...unusable });

    expect(decision).toEqual({ enabled: false, warnings: [] });
  });

  it.skipIf(inDocker)(
    "should hand the marker's reason over for the warning",
    () => {
      expect(decideInRust(usable)).toEqual({ enabled: true, warnings: [] });

      const { enabled, warnings } = decideInRust({
        ...usable,
        marker: 'daemon blew up\nlog line',
      });

      expect(enabled).toBe(false);
      expect(warnings).toHaveLength(1);
      expect(warnings[0].bodyLines[0]).toBe('Reason: daemon blew up');
    }
  );

  it('should keep no copy of what Rust decided', () => {
    const first = withNxJson(true, undefined);
    const second = withNxJson(true, undefined);
    first.reset();
    stage({ ...usable, nxDaemon: 'true' });
    expect(first.enabled()).toBe(true);

    // Deciding again would now say no
    stage({ ...usable, nxDaemon: 'false' });
    expect(first.enabled()).toBe(true);
    expect(second.enabled()).toBe(true);

    second.reset();
    expect(first.enabled()).toBe(false);
  });

  it('should gather the facts only for Rust to decide with', () => {
    const enablement = withNxJson(true, undefined);
    enablement.reset();
    stage(usable);
    workspace.mismatchChecks = 0;

    enablement.enabled();
    enablement.enabled();
    expect(workspace.mismatchChecks).toBe(1);

    enablement.reset();
    enablement.enabled();
    expect(workspace.mismatchChecks).toBe(2);
  });

  it('should have Rust forget its decision when the native client resets', () => {
    forgetDaemonEnablement.mockClear();

    new DaemonEnablement(false).reset();
    expect(forgetDaemonEnablement).not.toHaveBeenCalled();

    new DaemonEnablement(true).reset();
    expect(forgetDaemonEnablement).toHaveBeenCalledTimes(1);
  });

  // Last: nothing turns the daemon back on for this process
  it('should keep the daemon off once it is disabled for this process', () => {
    expect(decideInRust({ ...usable, nxDaemon: 'true' }).enabled).toBe(true);

    disableDaemonForThisProcess('no sockets in this sandbox');

    for (const scenario of everyMix()) {
      stage(scenario);
      for (const decidesInRust of either) {
        expect(
          decide(decidesInRust, scenario.useDaemonProcess),
          JSON.stringify({ ...scenario, decidesInRust })
        ).toEqual({ enabled: false, warnings: [] });
      }
    }
  });
});
