import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  HashPlanner,
  taskGraphReference,
  NativeDaemonClient as NativeBinding,
  TaskHasher,
  testOnlyTransferFileMap,
  transferProjectGraph,
} from '../../native';
import {
  adoptDaemonProjectGraph,
  prepareProjectGraphForRust,
  toRustProjectGraph,
  transformProjectGraphForRust,
} from '../../native/transform-objects';
import { ProjectGraphBuilder } from '../../project-graph/project-graph-builder';
import { createTaskGraph } from '../../tasks-runner/create-task-graph';
import {
  consumeMessagesFromSocket,
  messageFormat,
  parseMessage,
  writeMessage,
} from '../../utils/consume-messages-from-socket';
import { nxVersion } from '../../utils/versions';
import { serializeWithFallback } from '../socket-utils';

// The real binding against a fake daemon: values cross napi in both
// directions and only the socket carries a serialized form.
describe('native daemon client binding', () => {
  let dir: string;
  let server: Server;
  let requests: any[];
  let reply: (request: any) => unknown;
  let pushes: (request: any) => unknown[];
  let logs: Array<{ level: string; message: string }>;
  let sockets: Socket[];
  let formats: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nx-native-binding-'));
    const socketDir = join(dir, 's');
    mkdirSync(join(dir, 'workspace'));
    mkdirSync(join(dir, 'data', 'd'), { recursive: true });
    mkdirSync(socketDir);
    chmodSync(socketDir, 0o700);
    const socketPath = join(socketDir, 'd.sock');
    process.env.NX_WORKSPACE_DATA_DIRECTORY = join(dir, 'data');
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    writeFileSync(
      join(dir, 'data', 'd', 'server-process.json'),
      JSON.stringify({
        processId: process.pid,
        socketPath,
        nxVersion,
        nativeExperiment: true,
      })
    );
    requests = [];
    pushes = () => [];
    logs = [];
    sockets = [];
    formats = [];
    server = createServer((socket: Socket) => {
      sockets.push(socket);
      socket.on(
        'data',
        consumeMessagesFromSocket((message) => {
          const request = parseMessage<any>(message);
          requests.push(request);
          const format = messageFormat(message);
          formats.push(format);
          for (const push of pushes(request)) {
            writeMessage(socket, serializeWithFallback(push, format));
          }
          writeMessage(socket, serializeWithFallback(reply(request), format));
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  });

  afterEach(async () => {
    // Deleted rather than replaced: Rust reads the environment Node writes
    // through to.
    delete process.env.NX_WORKSPACE_DATA_DIRECTORY;
    delete process.env.NX_NATIVE_EXPERIMENT;
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function binding() {
    return new NativeBinding(
      {
        workspaceRoot: join(dir, 'workspace'),
        nxVersion,
        isPluginWorker: false,
        daemonScript: join(dir, 'missing.js'),
        nodeArgs: [],
      },
      undefined,
      (log) => logs.push(log)
    );
  }

  it('hands the daemon its logs to JS before the reply', async () => {
    pushes = () => [
      { type: 'EMIT_LOG', level: 'warn', message: 'careful' },
      { type: 'EMIT_LOG', level: 'log', message: 'hello' },
    ];
    reply = () => ['a.ts'];

    expect(await binding().glob(['*'])).toEqual(['a.ts']);
    expect(logs).toEqual([
      { level: 'warn', message: 'careful' },
      { level: 'log', message: 'hello' },
    ]);
  });

  it('sends and returns values as JSON.stringify and JSON.parse would', async () => {
    reply = (request) => request.data;
    const data = {
      when: new Date(0),
      skipped: undefined,
      fn: () => {},
      list: [1, undefined, 'x', { nested: true }],
      n: 1.5,
    };

    const result = await binding().processInBackground('./module', data);

    const expected = JSON.parse(JSON.stringify(data));
    expect(requests[0].data).toEqual(expected);
    expect(result).toEqual(expected);
  });

  it('leaves undefined background data out of the request, as JSON does', async () => {
    reply = () => null;

    await binding().processInBackground('./module', undefined);
    await binding().processInBackground('./module', null);

    expect('data' in requests[0]).toBe(false);
    expect(requests[1].data).toBeNull();
  });

  it('unboxes Number, String and Boolean objects, as JSON.stringify does', async () => {
    reply = (request) => request.data;
    const data = {
      n: new Number(3),
      b: new Boolean(false),
      s: new String('ab'),
      viaToJson: { toJSON: () => new Number(5) },
      list: [new String('x')],
      subclass: new (class extends Number {})(7),
      ownConversions: [
        Object.assign(new Boolean(false), { valueOf: () => true }),
        Object.assign(new Number(1), { valueOf: () => 2 }),
        Object.assign(new String('a'), { toString: () => 'b' }),
      ],
      bare: Object.assign(Object.create(null), { k: 1 }),
    };
    const expected = JSON.parse(JSON.stringify(data));

    expect(await binding().processInBackground('./module', data)).toEqual(
      expected
    );
    expect(
      await binding().processInBackground('./module', { ...data, big: 1n })
    ).toEqual({ ...expected, big: 1n });
    expect(formats).toEqual(['msgpack', 'msgpack']);
  });

  it('returns results larger than napi converts as JSON', async () => {
    const files = Array.from({ length: 600_000 }, (_, i) => ({
      file: `f${i}`,
      hash: `${i}`,
    }));
    reply = () => files;

    const result = await binding().getWorkspaceContextFileData();

    expect(result).toHaveLength(files.length);
    expect(result[599_999]).toEqual({ file: 'f599999', hash: '599999' });
  });

  it('reads a file name with an unpaired surrogate as U+FFFD', async () => {
    reply = () => [{ file: 'a\ud800.ts', hash: '1' }];

    expect(await binding().getWorkspaceContextFileData()).toEqual([
      { file: 'a\ufffd.ts', hash: '1' },
    ]);
  });

  it('rejects with the error object the daemon answered with', async () => {
    reply = () => ({ error: { name: 'SomeError', message: 'boom', n: 1 } });

    const error = await binding()
      .glob(['*'])
      .catch((e) => e);

    expect(error.code).toBe('DAEMON_ERROR');
    expect(error.daemonError).toEqual({
      name: 'SomeError',
      message: 'boom',
      n: 1,
    });
  });

  it('refuses a string a Rust string cannot hold', async () => {
    reply = () => null;

    expect(() =>
      binding().processInBackground('./module', { s: '\ud800' })
    ).toThrow('unpaired UTF-16 surrogate');
  });

  it('hashes a graph it received as one copied from JS, prepared or not', async () => {
    const builder = new ProjectGraphBuilder();
    builder.addNode({
      name: 'app',
      type: 'app',
      data: {
        root: 'apps/app',
        tags: ['web'],
        namedInputs: {
          prod: ['default', { fileset: '{projectRoot}/**/*.ts' }],
        },
        targets: {
          build: {
            executor: '@nx/my-plugin:build',
            inputs: ['prod', '^prod', { env: 'CI' }, { runtime: 'echo 1' }],
            outputs: ['{projectRoot}/dist'],
            options: { main: 'main.ts', retries: 2, ratio: 0.5, nested: {} },
            configurations: { production: { optimize: true } },
            parallelism: false,
          },
          lint: {
            executor: 'nx:run-script',
            options: { script: 'lint' },
            metadata: { scriptContent: 'eslint .' },
          },
        },
      },
    });
    builder.addNode({
      name: 'my-plugin',
      type: 'lib',
      data: {
        root: 'libs/my-plugin',
        namedInputs: { prod: ['default'] },
        metadata: { js: { packageName: '@nx/my-plugin' } } as any,
        targets: { build: {} },
      },
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:react',
      data: { version: '19.0.0', packageName: 'react' },
    });
    builder.addImplicitDependency('app', 'npm:react');
    builder.addImplicitDependency('app', 'my-plugin');
    const sent = builder.getUpdatedProjectGraph();
    reply = () => ({ projectGraph: sent, sourceMaps: {} });

    const { handle, projectGraph } =
      await binding().getProjectGraphAndSourceMaps();
    adoptDaemonProjectGraph(projectGraph, handle);
    const received = transformProjectGraphForRust(projectGraph);
    const copied = transferProjectGraph(toRustProjectGraph(projectGraph));

    const tasks = createTaskGraph(
      projectGraph,
      {},
      ['app'],
      ['build', 'lint'],
      undefined,
      {}
    );
    const ids = Object.keys(tasks.tasks);
    const files = testOnlyTransferFileMap(
      {
        app: [{ file: 'apps/app/main.ts', hash: 'a' }],
        'my-plugin': [{ file: 'libs/my-plugin/index.ts', hash: 'p' }],
      },
      []
    );
    const hash = (graphRef: typeof copied) => {
      const planner = new HashPlanner({}, graphRef);
      return new TaskHasher(
        join(dir, 'workspace'),
        graphRef,
        files.projectFiles,
        files.allWorkspaceFiles,
        Buffer.from('{}'),
        {},
        undefined,
        { selectivelyHashTsConfig: false },
        files.ignoredIndex,
        planner
      ).hashPlans(
        planner.getPlansReference(ids, taskGraphReference(tasks)),
        Object.fromEntries(ids.map((id) => [id, {}])),
        join(dir, 'workspace'),
        true
      );
    };

    expect(hash(received)).toEqual(hash(copied));

    const again = await binding().getProjectGraphAndSourceMaps();
    adoptDaemonProjectGraph(again.projectGraph, again.handle);
    prepareProjectGraphForRust(again.projectGraph);
    expect(hash(transformProjectGraphForRust(again.projectGraph))).toEqual(
      hash(copied)
    );
  });

  it('carries a BigInt both ways as MessagePack', async () => {
    reply = (request) => ({ echoed: request.data, wide: 2n ** 70n, zero: 0n });

    const result = await binding().processInBackground('./module', {
      size: -(2n ** 65n),
      zero: 0n,
      name: 'x',
    });

    expect(formats).toEqual(['msgpack']);
    expect(requests[0].data).toEqual({
      size: -(2n ** 65n),
      zero: 0n,
      name: 'x',
    });
    expect(result).toEqual({
      echoed: { size: -(2n ** 65n), zero: 0n, name: 'x' },
      wide: 2n ** 70n,
      zero: 0n,
    });
  });

  it('sends every request as MessagePack', async () => {
    reply = () => [];

    await binding().glob(['*']);

    expect(formats).toEqual(['msgpack']);
  });
});
