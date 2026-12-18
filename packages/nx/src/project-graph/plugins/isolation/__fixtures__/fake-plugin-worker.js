// A plugin worker that answers from a script instead of running a plugin:
// `node fake-plugin-worker.js <socket path>`. Each hook answers in its typed
// shape; `createNodes` puts the context it received into each project's
// metadata. A context whose `argv` holds `--fail=<message>` answers with a
// plugin error, and one holding `--log=<message>` first emits a log. A
// graph hook answers with the `fakeNodes` (by config file),
// `fakeDependencies`, `fakeMetadata` or `fakeFail` (for `fakeFailHooks`)
// its context's nx.json carries; `fakeEnvTag` names a variable whose value
// `createNodes` tags each project with. It speaks MessagePack, as the native host requires, so it runs
// under `@swc-node/register` to load Nx's encoder.
const { createServer } = require('net');
const { dirname } = require('path');
const {
  decodeMessagePack,
  encodeMessagePack,
} = require('../../../../utils/message-pack');

const socketPath = process.argv[2];

function send(socket, message) {
  const payload = encodeMessagePack(message);
  socket.write(`NX_MSG_${payload.length}:`);
  socket.write(payload);
}

function flag(request, name) {
  const prefix = `--${name}=`;
  const arg = request.payload?.context?.argv?.find((a) => a.startsWith(prefix));
  return arg?.slice(prefix.length);
}

function answer(request) {
  const nxJson = request.payload?.context?.nxJsonConfiguration ?? {};
  const failHooks = nxJson.fakeFailHooks ?? [
    'createDependencies',
    'createMetadata',
  ];
  const fail =
    flag(request, 'fail') ??
    (failHooks.includes(request.type) ? nxJson.fakeFail : undefined);
  if (fail) {
    return { success: false, error: { name: 'PluginError', message: fail } };
  }
  switch (request.type) {
    case 'load':
      return {
        success: true,
        name: 'fake-plugin',
        createNodesPattern: '**/project.json',
        hasCreateDependencies: true,
        hasCreateMetadata: true,
        hasPreTasksExecution: true,
        hasPostTasksExecution: true,
      };
    case 'setWorkerEnv':
      Object.assign(process.env, request.payload);
      return { success: true };
    case 'createNodes':
      if (nxJson.fakeEnvTag) {
        const tags = [process.env[nxJson.fakeEnvTag] ?? 'unset'];
        return {
          success: true,
          result: request.payload.configFiles.map((file) => [
            'fake-plugin',
            file,
            { projects: { [dirname(file)]: { tags } } },
          ]),
        };
      }
      if (nxJson.fakeNodes) {
        return {
          success: true,
          result: request.payload.configFiles.map((file) => [
            'fake-plugin',
            file,
            nxJson.fakeNodes[file] ?? {},
          ]),
        };
      }
      return {
        success: true,
        result: request.payload.configFiles.map((file) => [
          'fake-plugin',
          file,
          {
            projects: {
              [file]: {
                name: file,
                metadata: { context: request.payload.context },
              },
            },
          },
        ]),
      };
    case 'createDependencies':
      return {
        success: true,
        dependencies: nxJson.fakeDependencies ?? [
          { type: 'static', source: 'a', target: 'b' },
        ],
      };
    case 'createMetadata':
      return { success: true, metadata: nxJson.fakeMetadata ?? {} };
    case 'preTasksExecution':
      return { success: true, mutations: { FAKE: '1' } };
    default:
      return { success: true };
  }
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
      const request = decodeMessagePack(
        buffer.subarray(colon + 1, colon + 1 + length)
      );
      buffer = buffer.subarray(colon + 1 + length);
      const log = flag(request, 'log');
      if (log) {
        send(socket, { type: 'emitLog', level: 'warn', message: log });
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
