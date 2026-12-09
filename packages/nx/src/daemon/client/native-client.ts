import { ProjectGraphError } from '../../project-graph/error-types';
import {
  describeMessage,
  parseMessage,
} from '../../utils/consume-messages-from-socket';
import type { DelayedSpinner } from '../../utils/delayed-spinner';
import { isSandbox } from '../../utils/is-sandbox';
import { output } from '../../utils/output';
import { getPluginResolveConditionNodeArgs } from '../../plugins/js/utils/typescript';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';
import {
  nativeExperimentEnabled,
  NativeDaemonClient as NativeBinding,
  type NativeDaemonSubscription,
  type NativeDaemonLauncher,
  type NativeDaemonSubscriptionEvent,
} from '../../native';
import { join } from 'path';
import type {
  DaemonEnvelope,
  DaemonErrorCode,
  DaemonErrorDetails,
  DaemonRequestOf,
  DaemonRequestType,
  DaemonResponseOf,
  FileWatcherChanges,
  FileWatcherConfig,
} from '../generated/daemon-messages';
import { sandboxSocketHint } from '../sandbox-socket-hint';
import { serialize } from '../socket-utils';
import {
  DAEMON_DIR_FOR_CURRENT_WORKSPACE,
  DAEMON_OUTPUT_LOG_FILE,
} from '../tmp-dir';
import {
  DaemonClient,
  daemonPermissionException,
  daemonProcessException,
  errorMessage,
  type UnregisterCallback,
  WatcherFailedError,
} from './client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';
import { getDaemonEnv, getDaemonSpawnEnv } from './daemon-environment';

type SubscriptionCallback<T> = (
  error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
  data: T | null
) => void;

type GraphListener = Parameters<
  DaemonClient['registerProjectGraphRecomputationListener']
>[0];
type GraphListenerData = NonNullable<Parameters<GraphListener>[1]>;

interface GraphSubscription {
  listeners: Map<symbol, GraphListener>;
  registered: Promise<UnregisterCallback>;
}

/**
 * The daemon client behind `NX_NATIVE_EXPERIMENT`. Messages are built by
 * `DaemonClient`; connecting, starting, reconnecting and subscribing happen in
 * Rust (`native/daemon`).
 */
export class NativeDaemonClient extends DaemonClient {
  private native: NativeBinding | undefined;
  private graphSubscription: GraphSubscription | undefined;

  private binding(): NativeBinding {
    this.native ??= new NativeBinding(
      {
        workspaceRoot,
        daemonDir: DAEMON_DIR_FOR_CURRENT_WORKSPACE,
        nxVersion,
        isPluginWorker: !!global.NX_PLUGIN_WORKER,
        nativeExperiment: nativeExperimentEnabled(),
        launcher: global.NX_PLUGIN_WORKER ? undefined : daemonLauncher(),
      },
      async () => definedEntries(getDaemonSpawnEnv()),
      async () => definedEntries(getDaemonEnv()),
      ({ level, message }) =>
        console[level as 'log' | 'warn' | 'error'](message),
      (pid) => this.registerDaemonProcessWithMetricsService(pid ?? null)
    );
    return this.native;
  }

  protected override async sendToDaemonViaQueue<K extends DaemonRequestType>(
    messageToDaemon: DaemonRequestOf<K> & DaemonEnvelope,
    spinner?: DelayedSpinner
  ): Promise<DaemonResponseOf<K>> {
    let response: Buffer;
    try {
      response = await this.binding().send(
        messageToDaemon.type,
        serialize(messageToDaemon),
        spinner ? (message) => spinner.setMessage(message) : undefined
      );
    } catch (e) {
      throw toClientError(e);
    }
    let parsed: any;
    try {
      parsed = parseMessage<any>(response);
    } catch (e) {
      throw daemonProcessException(
        [
          'Could not deserialize response from Nx daemon.',
          `Message: ${errorMessage(e)}`,
          '\n',
          'Received:',
          describeMessage(response, { from: 'end' }),
          '\n',
        ].join('\n')
      );
    }
    if (parsed?.error) {
      throw parsed.error;
    }
    return parsed;
  }

  override async registerFileWatcher(
    config: FileWatcherConfig,
    callback: SubscriptionCallback<FileWatcherChanges>
  ): Promise<UnregisterCallback> {
    try {
      await this.getProjectGraphAndSourceMaps();
    } catch (e) {
      if (!(config.allowPartialGraph && e instanceof ProjectGraphError)) {
        throw e;
      }
    }
    return this.subscribe(() =>
      this.binding().registerFileWatcher(JSON.stringify(config), (event) =>
        forward(event, callback)
      )
    );
  }

  /**
   * Graph listeners share one native subscription, so a recomputed graph is
   * copied out of Rust and parsed once, however many listeners there are.
   */
  override async registerProjectGraphRecomputationListener(
    callback: GraphListener
  ): Promise<UnregisterCallback> {
    const subscription = (this.graphSubscription ??= this.subscribeToGraph());
    const id = Symbol();
    subscription.listeners.set(id, callback);
    let unsubscribe: UnregisterCallback;
    try {
      unsubscribe = await subscription.registered;
    } catch (e) {
      subscription.listeners.delete(id);
      this.retireGraphSubscription(subscription);
      throw e;
    }
    return () => {
      if (
        subscription.listeners.delete(id) &&
        subscription.listeners.size === 0
      ) {
        this.retireGraphSubscription(subscription);
        unsubscribe();
      }
    };
  }

  private subscribeToGraph(): GraphSubscription {
    const subscription: GraphSubscription = {
      listeners: new Map(),
      registered: this.subscribe(() =>
        this.binding().registerProjectGraphListener((event) => {
          // Rust ends the subscription after `closed`, and after an error while
          // reconnecting, which looks like any other error here. Later
          // listeners get a new subscription; these keep this one.
          if (event.kind === 'closed' || event.kind === 'error') {
            this.retireGraphSubscription(subscription);
          }
          forward<GraphListenerData>(event, (error, data) => {
            for (const listener of subscription.listeners.values()) {
              listener(error, data);
            }
          });
        })
      ),
    };
    return subscription;
  }

  private retireGraphSubscription(subscription: GraphSubscription): void {
    if (this.graphSubscription === subscription) {
      this.graphSubscription = undefined;
    }
  }

  private async subscribe(
    register: () => Promise<NativeDaemonSubscription>
  ): Promise<UnregisterCallback> {
    let subscription: NativeDaemonSubscription;
    try {
      subscription = await register();
    } catch (e) {
      throw toClientError(e);
    }
    return () => subscription.unsubscribe();
  }

  override async isServerAvailable(): Promise<boolean> {
    try {
      return await this.binding().isServerAvailable();
    } catch (e) {
      throw toClientError(e);
    }
  }

  override async startInBackground(): Promise<number> {
    try {
      return await this.binding().startInBackground();
    } catch (e) {
      throw toClientError(e);
    }
  }

  override async stop(): Promise<void> {
    try {
      this.binding().stop();
    } catch (e) {
      const error = toClientError(e);
      output.error({
        title:
          (error instanceof Error && error.message) ||
          'Something unexpected went wrong when stopping the daemon server',
      });
    }
  }

  override reset() {
    super.reset();
    this.graphSubscription = undefined;
    void this.native?.reset();
  }
}

/** How to start a daemon. None of it changes during a run. */
function daemonLauncher(): NativeDaemonLauncher {
  return {
    program: process.execPath,
    args: [
      ...getPluginResolveConditionNodeArgs(),
      join(__dirname, '../server/start.js'),
    ],
    cwd: workspaceRoot,
    logFile: DAEMON_OUTPUT_LOG_FILE,
  };
}

function forward<T>(
  event: NativeDaemonSubscriptionEvent,
  callback: SubscriptionCallback<T>
) {
  switch (event.kind) {
    case 'data': {
      let data: T;
      try {
        data = parseMessage<T>(event.data!);
      } catch (e) {
        return callback(e instanceof Error ? e : new Error(String(e)), null);
      }
      return callback(null, data);
    }
    case 'watcherFailed':
      return callback(new WatcherFailedError(event.message!), null);
    case 'error':
      // `nx watch` and `nx graph --watch` exit on a daemon mismatch only when
      // they see its type.
      return callback(
        mismatchError(event.code as DaemonErrorCode | undefined) ??
          new Error(event.message),
        null
      );
    case 'reconnecting':
    case 'reconnected':
    case 'closed':
      return callback(event.kind, null);
  }
}

function definedEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function mismatchError(code: DaemonErrorCode | undefined): Error | undefined {
  switch (code) {
    case 'DAEMON_VERSION_MISMATCH':
      return new VersionMismatchError();
    case 'DAEMON_MODE_MISMATCH':
      // The daemon runs in the other mode from this client.
      return new DaemonModeMismatchError(!nativeExperimentEnabled());
  }
}

/** Rebuilds the error the TS client throws for the same failure. */
function toClientError(e: unknown): unknown {
  let details: DaemonErrorDetails;
  try {
    details = JSON.parse((e as Error).message);
  } catch {
    return e;
  }
  const mismatch = mismatchError(details.code);
  if (mismatch) {
    return mismatch;
  }
  switch (details.code) {
    case 'DAEMON_CONNECT_PERMISSION_DENIED':
      return daemonPermissionException(details.socketPath!, details.detail!);
    case 'DAEMON_CONNECT_NOT_FOUND':
      return daemonProcessException(
        [
          'The Daemon Server is not running',
          ...(isSandbox() ? sandboxSocketHint() : []),
        ].join('\n')
      );
    case 'DAEMON_CONNECT_REFUSED':
      return daemonProcessException(
        'A server instance had not been fully shut down. Please try running the command again.',
        { transient: true }
      );
    case 'DAEMON_CONNECT_RESET':
      return daemonProcessException(
        'Unable to connect to the daemon process.',
        {
          transient: true,
        }
      );
    case 'DAEMON_CONNECTION_CLOSED':
      return daemonProcessException(details.message, { transient: true });
    case 'DAEMON_DESERIALIZE':
      return daemonProcessException(
        [
          'Could not deserialize response from Nx daemon.',
          `Message: ${details.message}`,
          '\n',
          'Received:',
          details.tail,
          '\n',
        ].join('\n')
      );
    case 'DAEMON_START_REFUSED_BIND':
    case 'DAEMON_START_FAILED': {
      const certain = details.code === 'DAEMON_START_REFUSED_BIND';
      return daemonProcessException(
        [
          details.message,
          ...(certain || isSandbox() ? sandboxSocketHint({ certain }) : []),
        ].join('\n')
      );
    }
    case 'DAEMON_NOT_RUNNING':
    case 'DAEMON_CONNECT_FAILED':
    case 'DAEMON_FRAMING':
    case 'DAEMON_IO':
    case 'DAEMON_PLUGIN_CONNECTION_LOST':
      return daemonProcessException(details.message);
    default:
      return new Error(details.message);
  }
}
