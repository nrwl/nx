import type { Stats } from 'webpack';
import type { Configuration as WebpackDevServerConfiguration } from 'webpack-dev-server';
import { Observable } from 'rxjs';

// webpack-dev-server 5 types the module as the class and 6 as its default
// export, so `typeof import('webpack-dev-server')` only constructs on 5.
type WebpackDevServerConstructor = new (
  options: WebpackDevServerConfiguration,
  compiler: any
) => { start(): Promise<void>; stop(): Promise<void> };

export function runWebpackDevServer(
  config: any,
  webpack: typeof import('webpack'),
  WebpackDevServer: WebpackDevServerConstructor
): Observable<{ stats: any; baseUrl: string }> {
  return new Observable((subscriber) => {
    const webpackCompiler: any = webpack(config);

    let baseUrl: string;

    webpackCompiler.hooks.done.tap('build-webpack', (stats: Stats) => {
      subscriber.next({ stats, baseUrl });
    });

    const devServerConfig = (config as any).devServer || {};

    const originalOnListen = devServerConfig.onListening;

    devServerConfig.onListening = function (server: any) {
      if (typeof originalOnListen === 'function') {
        originalOnListen(server);
      }

      const devServerOptions: WebpackDevServerConfiguration = server.options;
      const { devMiddleware } = devServerOptions;
      if (!devMiddleware) {
        throw new Error('Expected the dev server to define devMiddleware.');
      }

      baseUrl = `${server.options.https ? 'https' : 'http'}://${
        server.options.host
      }:${server.options.port}${devMiddleware.publicPath}`;
    };

    const webpackServer = new WebpackDevServer(
      devServerConfig,
      webpackCompiler as any
    );

    try {
      webpackServer.start().catch((err) => subscriber.error(err));
      return () => webpackServer.stop();
    } catch (e) {
      throw new Error('Could not start start dev server');
    }
  });
}
