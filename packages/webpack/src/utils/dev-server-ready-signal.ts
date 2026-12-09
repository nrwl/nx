import type { AddressInfo } from 'net';
import type { Compiler } from 'webpack';

// Set on the plugins that report readiness, so inference can find them in a
// config it has loaded
export const READY_SIGNAL_PLUGIN = Symbol.for('@nx/ready-signal-plugin');

/** Whether the dev server of this config will report its readiness. */
export function sendsReadySignal(config: {
  devServer?: unknown;
  plugins?: unknown[];
}): boolean {
  return (
    typeof config.devServer === 'object' &&
    !!config.devServer &&
    !!config.plugins?.some(
      (plugin) =>
        (typeof plugin === 'object' || typeof plugin === 'function') &&
        plugin !== null &&
        READY_SIGNAL_PLUGIN in plugin &&
        plugin[READY_SIGNAL_PLUGIN]
    )
  );
}

interface DevServerOptions {
  onListening?: (this: unknown, server: any) => void;
}

/**
 * Reports the dev server's address to an Nx task whose readyWhen is `signal`.
 * `webpack-cli serve` starts the server from `devServer` after plugins apply.
 * From 7.3, it adds webpack-dev-server 6+ to a single config as its last
 * plugin, with a copy of `devServer`.
 */
export function applyDevServerReadySignal(compiler: Compiler): void {
  const devServer = compiler.options.devServer as
    | DevServerOptions
    | false
    | undefined;
  if (!devServer || !process.env.NX_READY_SIGNAL_SOCKET) {
    return;
  }
  const { emitReadySignal } =
    require('@nx/devkit/executors') as typeof import('@nx/devkit/executors');
  const options =
    [...compiler.options.plugins].reverse().find(isDevServerPlugin)?.options ??
    devServer;
  const onListening = options.onListening;
  options.onListening = function (server) {
    onListening?.call(this, server);
    emitReadySignal(getDevServerUrl(server));
  };
}

// Matched by shape: webpack-cli imports webpack-dev-server as ESM, a different
// class from the one `require` returns
function isDevServerPlugin<T>(
  plugin: T
): plugin is T & { options: DevServerOptions } {
  const server = plugin as {
    constructor?: { getFreePort?: unknown; getHostname?: unknown };
    options?: unknown;
  } | null;
  return (
    typeof server?.constructor?.getFreePort === 'function' &&
    typeof server.constructor.getHostname === 'function' &&
    typeof server.options === 'object' &&
    server.options !== null
  );
}

/** Reports the dev server's address to an Nx task whose readyWhen is `signal`. */
export class NxReadySignalPlugin {
  readonly [READY_SIGNAL_PLUGIN] = true;

  apply(compiler: Compiler): void {
    applyDevServerReadySignal(compiler);
  }
}

export function getDevServerUrl(server: {
  server?: { address(): AddressInfo | string | null };
  options?: { server?: string | { type?: string } };
}): string | undefined {
  const { getListeningUrl } =
    require('@nx/devkit/internals/executors') as typeof import('@nx/devkit/internals/executors');
  const type =
    typeof server.options?.server === 'string'
      ? server.options.server
      : server.options?.server?.type;
  return getListeningUrl(server.server?.address(), !!type && type !== 'http');
}
