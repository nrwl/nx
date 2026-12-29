// Runs http-server's bin unchanged and tells the file-server executor once its
// server listens. A probe from outside can't tell whose server answers.
const { errorMonitor } = require('events');
const { createServer } = require('net');
const { dirname, join } = require('path');

// EX_TEMPFAIL: the port was taken, so the executor retries on another one
const ADDRESS_IN_USE_EXIT_CODE = 75;
const OTHER_LOOPBACK = {
  '::1': '127.0.0.1',
  '127.0.0.1': '::1',
  '0.0.0.0': '::1',
};

const [bin, loopbacks] = process.argv.splice(2, 2);
process.argv[1] = bin;
const { HttpServer } = require(
  join(dirname(bin), '..', 'lib', 'http-server.js')
);

// Windows reports EACCES when another process holds the port exclusively.
// Elsewhere EACCES is a permission error, so it keeps its own failure.
const TAKEN_CODES =
  process.platform === 'win32' ? ['EADDRINUSE', 'EACCES'] : ['EADDRINUSE'];
function exitIfTaken(e) {
  if (TAKEN_CODES.includes(e.code)) {
    process.exit(ADDRESS_IN_USE_EXIT_CODE);
  }
}

const listen = HttpServer.prototype.listen;
HttpServer.prototype.listen = function (...args) {
  const server = this.server;
  // The bin's callback prints the url and opens a browser, so it waits for both loopbacks
  const onListening = typeof args.at(-1) === 'function' ? args.pop() : null;
  const ready = () => {
    onListening?.call(server);
    process.send({ type: 'listening' });
  };
  // A monitor keeps Node's own crash for every other listen error
  server.on(errorMonitor, exitIfTaken);
  server.once('listening', () => {
    server.off(errorMonitor, exitIfTaken);
    const { address, port } = server.address();
    const otherLoopback = loopbacks === 'both' && OTHER_LOOPBACK[address];
    if (!otherLoopback) {
      return ready();
    }
    // A localhost url can resolve to either loopback, so serve the port on both
    const other = createServer((socket) => server.emit('connection', socket));
    const onBindError = (e) => {
      exitIfTaken(e);
      // Best effort: without the other loopback the server still runs on this one
      ready();
    };
    other
      .once('error', onBindError)
      .once('listening', () => {
        other.off('error', onBindError);
        ready();
      })
      .listen(port, otherLoopback);
  });
  return listen.apply(this, args);
};

require(bin);
