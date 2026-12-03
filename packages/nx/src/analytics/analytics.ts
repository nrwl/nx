import { readNxJson } from '../config/nx-json';
import { isAnalyticsEnabled } from '../utils/analytics-enabled';
import { workspaceRoot } from '../utils/workspace-root';
import { nxVersion } from '../utils/versions';
import { IS_WASM } from '../native';
import type {
  initializeTelemetry as InitializeTelemetryType,
  initializeTelemetryWithSessionId as InitializeTelemetryWithSessionIdType,
  flushTelemetry as FlushTelemetryType,
  trackEvent as TrackEventType,
  trackPageView as TrackPageViewType,
  getEventDimensions as GetEventDimensionsType,
  EventDimensions,
} from '../native';
import parse = require('semver/functions/parse');
import valid = require('semver/functions/valid');
import * as os from 'os';
import { createHash } from 'crypto';
import { getCurrentMachineId } from '../utils/machine-id-cache';
import { handleImport } from '../utils/handle-import';
import { isCI } from '../utils/is-ci';
import { generateWorkspaceId } from '../utils/workspace-id';
import { getDbConnection } from '../utils/db-connection';

// Conditionally import telemetry functions only on non-WASM platforms
let initializeTelemetry: typeof InitializeTelemetryType;
let initializeTelemetryWithSessionId: typeof InitializeTelemetryWithSessionIdType;
let flushTelemetry: typeof FlushTelemetryType;
let trackEventNative: typeof TrackEventType;
let trackPageViewNative: typeof TrackPageViewType;

let getEventDimensions: typeof GetEventDimensionsType | undefined;

if (!IS_WASM) {
  const nativeModule = require('../native');
  initializeTelemetry = nativeModule.initializeTelemetry;
  initializeTelemetryWithSessionId =
    nativeModule.initializeTelemetryWithSessionId;
  flushTelemetry = nativeModule.flushTelemetry;
  trackEventNative = nativeModule.trackEvent;
  trackPageViewNative = nativeModule.trackPageView;
  getEventDimensions = nativeModule.getEventDimensions;
}

export const customDimensions = IS_WASM
  ? null
  : (getEventDimensions?.() ?? null);

export type EventParameters = Partial<
  Record<EventDimensions[keyof EventDimensions], string | number | boolean>
>;

let _telemetryInitialized = false;

/**
 * Fraction of sessions that report perf spans. Stamping this rate on a
 * measure's detail (as the sampleRate dimension) opts it into sampling; see
 * is_sampled_in in native/telemetry/service.rs. Multiply GA counts by 1/rate.
 */
export const PERF_SPAN_SAMPLE_RATE = 0.1;

export async function startAnalytics() {
  // Analytics not supported on WASM
  if (IS_WASM) {
    return;
  }

  // Analytics must never break the command that triggered it; callers await
  // this bare. Nothing below (nx.json read, package-manager version
  // detection, machine id, telemetry init) may throw past this boundary -
  // on any failure, continue without telemetry.
  try {
    const nxJson = readNxJson(workspaceRoot);
    if (!isAnalyticsEnabled(nxJson)) {
      return;
    }

    const rawWorkspaceId = generateWorkspaceId(workspaceRoot, nxJson);
    if (!rawWorkspaceId) {
      // Not a git repo — no telemetry
      return;
    }
    const isNxCloud = !!(nxJson?.nxCloudId ?? nxJson?.nxCloudAccessToken);
    // The Nx Cloud id or access token is a credential; the repo key is
    // already a digest.
    const workspaceId = isNxCloud
      ? createHash('sha256').update(rawWorkspaceId).digest('hex')
      : rawWorkspaceId;
    // A CI fleet is not a user: shared images bake in /etc/machine-id, so a
    // uid would collapse whole fleets into one GA "user" (and trip per-user
    // collection caps). GA falls back to cid = workspace for CI traffic.
    const userId = isCI() ? undefined : await getTelemetryUserId(workspaceId);
    const packageManagerInfo = await getPackageManagerInfo();

    const nodeVersion = parse(process.version);
    const nodeVersionString = nodeVersion
      ? `${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.patch}`
      : 'unknown';

    const commonArgs = [
      workspaceId,
      userId,
      nxVersion,
      packageManagerInfo.name,
      packageManagerInfo.version,
      nodeVersionString,
      os.arch(),
      os.platform(),
      os.release(),
      !!isCI(),
      isNxCloud,
    ] as const;

    const sessionId = process.env.NX_ANALYTICS_SESSION_ID;

    if (sessionId) {
      // Plugin worker path — reuse session ID from parent, no DB needed
      initializeTelemetryWithSessionId(
        sessionId,
        ...commonArgs,
        PERF_SPAN_SAMPLE_RATE
      );
    } else {
      // CLI/daemon path — get session from DB, set env var for children
      const dbConnection = getDbConnection();
      const newSessionId = initializeTelemetry(dbConnection, ...commonArgs);
      process.env.NX_ANALYTICS_SESSION_ID = newSessionId;
    }

    _telemetryInitialized = true;

    // Flush analytics automatically on process exit so every code path
    // is covered without needing explicit exitAndFlushAnalytics() calls.
    process.on('exit', () => {
      flushAnalytics();
    });
  } catch (error) {
    // If telemetry fails to initialize, continue without it
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.log(
        `Failed to initialize telemetry: ${
          error instanceof Error ? error.message : error
        }`
      );
    }
  }
}

export function reportNxAddCommand(packageName: string, version: string) {
  if (!customDimensions) {
    return;
  }
  reportCommandRunEvent('add', {
    [customDimensions.packageName]: packageName,
    [customDimensions.packageVersion]: version,
  });
}

export function reportNxGenerateCommand(generator: string) {
  if (!customDimensions) {
    return;
  }
  reportCommandRunEvent('generate', {
    [customDimensions.generatorName]: generator,
  });
}

export function reportCommandRunEvent(
  command: string,
  parameters?: Record<string, any>,
  args?: Record<string, any>
) {
  command = command === 'g' ? 'generate' : command;
  let pageLocation = command;
  if (args) {
    const qs = argsToQueryString(args);
    if (qs) {
      pageLocation = `${command}?${qs}`;
    }
  }
  trackPageView(command, pageLocation, parameters);
}

export function reportEvent(name: string, eventParameters?: EventParameters) {
  trackEvent(name, eventParameters);
}

const SKIP_ARGS_KEYS = new Set([
  '$0',
  '_',
  '__overrides_unparsed__',
  '__overrides__',
]);

// String args with fixed enum values that are safe to include in analytics.
// All boolean and number args are included automatically.
const ALLOWED_STRING_ARGS = new Set([
  'outputStyle',
  'type',
  'view',
  'access',
  'preset',
  'interactive',
  'printConfig',
  'resolveVersionPlans',
]);

export function argsToQueryString(args: Record<string, any>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args)) {
    if (SKIP_ARGS_KEYS.has(key)) continue;
    if (value === undefined || value === null) continue;

    if (typeof value === 'boolean' || typeof value === 'number') {
      params.append(key, String(value));
    } else if (typeof value === 'string' && ALLOWED_STRING_ARGS.has(key)) {
      params.append(key, value);
    }
    // All other types (strings, arrays, objects) are dropped
  }
  return params.toString();
}

function trackEvent(eventName: string, parameters?: EventParameters) {
  if (_telemetryInitialized) {
    // Convert parameters to string map for Rust
    const stringParams: Record<string, string> = {};
    if (parameters) {
      for (const [key, value] of Object.entries(parameters)) {
        if (value !== undefined && value !== null) {
          stringParams[key] = String(value);
        }
      }
    }

    // Fire and forget - synchronous call
    try {
      trackEventNative(eventName, stringParams);
    } catch {
      // Silently ignore errors
    }
  }
}

function trackPageView(
  pageTitle: string,
  pageLocation?: string,
  parameters?: Record<string, string | number | boolean>
) {
  if (_telemetryInitialized) {
    // Convert parameters to string map for Rust
    const stringParams: Record<string, string> = {};
    if (parameters) {
      for (const [key, value] of Object.entries(parameters)) {
        if (value !== undefined && value !== null) {
          stringParams[key] = String(value);
        }
      }
    }

    // Fire and forget - synchronous call
    try {
      trackPageViewNative(pageTitle, pageLocation, stringParams);
    } catch {
      // Silently ignore errors
    }
  }
}

export function flushAnalytics() {
  if (_telemetryInitialized) {
    try {
      flushTelemetry();
    } catch (error) {
      // Failure to report analytics shouldn't crash the CLI
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.log(
          `Failed to flush telemetry: ${error instanceof Error ? error.message : error}`
        );
      }
    }
  }
}

async function getPackageManagerInfo() {
  // Imported on use: a process with analytics off never needs the module.
  const { detectPackageManager, getPackageManagerVersion } = await handleImport<
    typeof import('../utils/package-manager')
  >('../utils/package-manager.js', __dirname);
  const name = detectPackageManager();
  // `<pm> --version` is a process spawn. The package manager that launched nx
  // already reported its version, and child nx processes inherit ours.
  const version = (process.env.NX_ANALYTICS_PACKAGE_MANAGER_VERSION ??=
    getInvokingPackageManagerVersion(name) ?? getPackageManagerVersion(name));
  return { name, version };
}

function getInvokingPackageManagerVersion(
  packageManager: string
): string | undefined {
  const [invoker, version] =
    process.env.npm_config_user_agent?.split(' ')[0].split('/') ?? [];
  return invoker === packageManager && valid(version) ? version : undefined;
}

// Mix workspace id in: shared Docker images (Gitpod, Cypress, etc.) bake
// in /etc/machine-id, so machine-id alone collapses many users into one.
async function getTelemetryUserId(workspaceId: string): Promise<string> {
  const machineId = await getCurrentMachineId();
  return createHash('sha256')
    .update(`${machineId}|${workspaceId}`)
    .digest('hex');
}
