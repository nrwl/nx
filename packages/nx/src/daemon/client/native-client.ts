import { ProjectGraphError } from '../../project-graph/error-types';
import type { DelayedSpinner } from '../../utils/delayed-spinner';
import { isSandbox } from '../../utils/is-sandbox';
import { output } from '../../utils/output';
import { getPluginResolveConditionNodeArgs } from '../../plugins/js/utils/typescript';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';
import {
  DaemonErrorCode,
  nativeExperimentEnabled,
  NativeDaemonClient as NativeBinding,
  type NativeDaemonSubscription,
  type NativeDaemonSubscriptionEvent,
} from '../../native';
import { join } from 'path';
import type {
  DaemonEnvelope,
  DaemonErrorDetails,
  DaemonRequestOf,
  DaemonRequestType,
  DaemonResponseOf,
  FileWatcherChanges,
  FileWatcherConfig,
} from '../generated/daemon-messages';
import { sandboxSocketHint } from '../sandbox-socket-hint';
import {
  DaemonClient,
  daemonPermissionException,
  daemonProcessException,
  type UnregisterCallback,
  WatcherFailedError,
} from './client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';

type SubscriptionCallback<T> = (
  error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
  data: T | null
) => void;

/**
 * The daemon client behind `NX_NATIVE_EXPERIMENT`. Messages are built by
 * `DaemonClient`; connecting, starting, reconnecting and subscribing happen in
 * Rust (`native/daemon`).
 */
export class NativeDaemonClient extends DaemonClient {
  private native: NativeBinding | undefined;

  private binding(): NativeBinding {
    this.native ??= new NativeBinding(
      {
        workspaceRoot,
        nxVersion,
        isPluginWorker: !!global.NX_PLUGIN_WORKER,
        daemonScript: join(__dirname, '../server/start.js'),
        nodeArgs: getPluginResolveConditionNodeArgs(),
      },
      () => process.env,
      (pid) => this.registerDaemonProcessWithMetricsService(pid ?? null)
    );
    return this.native;
  }

  protected override async sendToDaemonViaQueue<K extends DaemonRequestType>(
    messageToDaemon: DaemonRequestOf<K> & DaemonEnvelope,
    spinner?: DelayedSpinner
  ): Promise<DaemonResponseOf<K>> {
    let response: any;
    try {
      response = await this.binding().send(
        messageToDaemon.type,
        JSON.stringify(messageToDaemon),
        spinner ? (message) => spinner.setMessage(message) : undefined
      );
    } catch (e) {
      throw toClientError(e);
    }
    if (response?.error) {
      throw response.error;
    }
    return response;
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

  override async registerProjectGraphRecomputationListener(
    callback: Parameters<
      DaemonClient['registerProjectGraphRecomputationListener']
    >[0]
  ): Promise<UnregisterCallback> {
    return this.subscribe(() =>
      this.binding().registerProjectGraphListener((event) =>
        forward(event, callback)
      )
    );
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
    void this.native?.reset();
  }
}

function forward<T>(
  event: NativeDaemonSubscriptionEvent,
  callback: SubscriptionCallback<T>
) {
  switch (event.kind) {
    case 'data':
      return callback(null, event.data);
    case 'watcherFailed':
      return callback(new WatcherFailedError(event.message!), null);
    case 'error':
      // `nx watch` and `nx graph --watch` exit on a daemon mismatch only when
      // they see its type.
      return callback(
        mismatchError(event.code) ?? new Error(event.message),
        null
      );
    case 'reconnecting':
    case 'reconnected':
    case 'closed':
      return callback(event.kind, null);
  }
}

function mismatchError(code: DaemonErrorCode | undefined): Error | undefined {
  switch (code) {
    case DaemonErrorCode.DaemonVersionMismatch:
      return new VersionMismatchError();
    case DaemonErrorCode.DaemonModeMismatch:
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
    case DaemonErrorCode.DaemonConnectPermissionDenied:
      return daemonPermissionException(details.socketPath!, details.detail!);
    case DaemonErrorCode.DaemonConnectNotFound:
      return daemonProcessException(
        [
          'The Daemon Server is not running',
          ...(isSandbox() ? sandboxSocketHint() : []),
        ].join('\n')
      );
    case DaemonErrorCode.DaemonConnectRefused:
      return daemonProcessException(
        'A server instance had not been fully shut down. Please try running the command again.',
        { transient: true }
      );
    case DaemonErrorCode.DaemonConnectReset:
      return daemonProcessException(
        'Unable to connect to the daemon process.',
        {
          transient: true,
        }
      );
    case DaemonErrorCode.DaemonConnectionClosed:
      return daemonProcessException(details.message, { transient: true });
    case DaemonErrorCode.DaemonDeserialize:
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
    case DaemonErrorCode.DaemonStartRefusedBind:
    case DaemonErrorCode.DaemonStartFailed: {
      const certain = details.code === DaemonErrorCode.DaemonStartRefusedBind;
      return daemonProcessException(
        [
          details.message,
          ...(certain || isSandbox() ? sandboxSocketHint({ certain }) : []),
        ].join('\n')
      );
    }
    case DaemonErrorCode.DaemonNotRunning:
    case DaemonErrorCode.DaemonConnectFailed:
    case DaemonErrorCode.DaemonFraming:
    case DaemonErrorCode.DaemonIo:
    case DaemonErrorCode.DaemonPluginConnectionLost:
      return daemonProcessException(details.message);
    default:
      return new Error(details.message);
  }
}
