// Must be the first import — see enable-compile-cache.ts.
import '../../../utils/enable-compile-cache';
// Captures Node's .js loader before user code can hook it, see native-js-loader.ts.
import '../native-js-loader';
import { output } from '../../../utils/output';
import { startJsHost } from './js-host';

const channelPath = process.env.NX_DAEMON_JS_HOST_SOCKET;
// No client sets this, so left set it reads as a changed env key and rebuilds
// the graph.
delete process.env.NX_DAEMON_JS_HOST_SOCKET;
if (!channelPath) {
  output.error({
    title: 'The Nx daemon JS host needs NX_DAEMON_JS_HOST_SOCKET',
  });
  process.exit(1);
}

startJsHost(channelPath).catch((err) => {
  output.error({
    title:
      (err instanceof Error && err.message) ||
      'The Nx daemon JS host could not reach the daemon',
  });
  process.exit(1);
});
