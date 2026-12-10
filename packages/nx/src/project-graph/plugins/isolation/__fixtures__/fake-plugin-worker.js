// A plugin worker that answers from a script instead of running a plugin:
// `node fake-plugin-worker.js <socket path>`. Each result payload echoes its
// request. A request whose `payload.context.fail` is set answers with a plugin
// error, and one whose `payload.context.log` is set first emits a log.
const { createServer } = require('net');

const socketPath = process.argv[2];
function send(socket, message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  socket.write(`NX_MSG_${payload.length}:`);
  socket.write(payload);
}

function answer(request) {
  if (request.type === 'load') {
    return {
      success: true,
      name: 'fake-plugin',
      createNodesPattern: '**/project.json',
      hasCreateDependencies: true,
      hasCreateMetadata: true,
      hasPreTasksExecution: true,
      hasPostTasksExecution: true,
    };
  }
  if (request.payload?.context?.fail) {
    return {
      success: false,
      error: { name: 'PluginError', message: request.payload.context.fail },
    };
  }
  return { success: true, result: request.payload };
}

const server = createServer((socket) => {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const colon = buffer.indexOf(':');
      if (colon === -1) return;
      const length = Number(buffer.subarray(7, colon).toString('ascii'));
      if (buffer.length < colon + 1 + length) return;
      const request = JSON.parse(
        buffer.subarray(colon + 1, colon + 1 + length).toString('utf8')
      );
      buffer = buffer.subarray(colon + 1 + length);
      if (request.payload?.context?.log) {
        send(socket, {
          type: 'emitLog',
          level: 'warn',
          message: request.payload.context.log,
        });
      }
      send(socket, {
        type: `${request.type}Result`,
        payload: answer(request),
        tx: request.tx,
      });
    }
  });
  socket.on('end', () => process.exit(0));
});
server.listen(socketPath, () => process.stdout.write('fake worker ready\n'));
