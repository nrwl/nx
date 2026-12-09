import type { ExecutorContext } from '@nx/devkit/executors';
import type { ChildProcess } from 'child_process';
import { lookup } from 'dns/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer as createHttpServer, get } from 'http';
import { createServer, isIPv6, type AddressInfo, type Server } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { waitForPortOpen } from '../../utils/wait-for-port-open';
import fileServerExecutor from './file-server.impl';
import type { Schema } from './schema';

const children = vi.hoisted(() => [] as ChildProcess[]);
const portChecks = vi.hoisted(() => [] as number[]);

// A queued result stands in for a check that ran just before another server
// took the port, or for a port the test reserved
vi.mock('detect-port', async (importOriginal) => {
  const actual = await importOriginal<typeof import('detect-port')>();
  return {
    default: (port: number) =>
      portChecks.length
        ? Promise.resolve(portChecks.shift())
        : actual.default(port),
  };
});

// The executor resolves http-server from `module.paths`, which vitest leaves empty
vi.mock('@nx/devkit/internals/utils', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@nx/devkit/internals/utils')>();
  return {
    ...actual,
    readModulePackageJson: (specifier: string) =>
      actual.readModulePackageJson(specifier, [__dirname]),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      const child = actual.fork(...args);
      children.push(child);
      return child;
    },
  };
});

function listen(port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer()
      .once('error', reject)
      .listen(port, host, () => resolve(server));
  });
}

// fetch refuses port 10080, which listen(0) can return on some hosts
const getText = (url: string) =>
  new Promise<string>((resolve, reject) =>
    get(url, (res) => {
      let body = '';
      res
        .setEncoding('utf8')
        .on('data', (chunk) => (body += chunk))
        .on('end', () => resolve(body));
    }).on('error', reject)
  );

const close = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

// The cases probe 127.0.0.1 and ::1, so the port must be free on each loopback
// the host has
async function getFreePort(): Promise<number> {
  for (;;) {
    const requestedPort = process.env.NX_E2E_PORT_POOL
      ? await (await import('@nx/devkit/internal-testing-utils')).reservePort()
      : 0;
    const ipv4 = await listen(requestedPort, '127.0.0.1');
    const { port } = ipv4.address() as AddressInfo;
    let free = true;
    const ipv6 = await listen(port, '::1').catch((e) => {
      if (e.code === 'EADDRINUSE') {
        free = false;
      } else if (e.code !== 'EADDRNOTAVAIL') {
        throw e;
      }
      return null;
    });
    await Promise.all([ipv4, ipv6].filter(Boolean).map(close));
    if (free) return port;
  }
}

describe('fileServerExecutor', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'file-server-'));
    writeFileSync(join(root, 'index.html'), '<html></html>');
  });

  afterEach(() => {
    children.splice(0).forEach((child) => child.kill());
    portChecks.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  const serve = (options: Partial<Schema>) =>
    fileServerExecutor(
      {
        staticFilePath: root,
        spa: false,
        parallel: false,
        withDeps: false,
        cacheSeconds: -1,
        ...options,
      },
      { root } as ExecutorContext
    );

  it.each([
    [undefined, 'localhost'],
    ['::', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
  ])(
    'with host %j, yields the url once the server listens',
    async (host, urlHost) => {
      const port = await getFreePort();
      const url = `http://${urlHost}:${port}/`;
      const executor = serve({ host, port });

      expect((await executor.next()).value).toEqual({
        success: true,
        baseUrl: url,
      });
      await expect(
        waitForPortOpen(port, { host: urlHost, retries: 0 })
      ).resolves.toBeUndefined();

      children[0].kill();
      expect(await executor.next()).toMatchObject({ done: true });
    }
  );

  it('ends without a url when the server exits before it listens', async () => {
    // No cert.pem in the served directory's cwd, so http-server exits
    const executor = serve({ ssl: true, port: await getFreePort() });

    expect(await executor.next()).toEqual({
      done: true,
      value: { success: false },
    });
  });

  it('ends without a url when the server process fails to start', async () => {
    const executor = fileServerExecutor(
      {
        staticFilePath: root,
        spa: false,
        parallel: false,
        withDeps: false,
        cacheSeconds: -1,
        port: await getFreePort(),
      },
      // The missing cwd fails the fork itself
      { root: join(root, 'missing') } as ExecutorContext
    );

    expect(await executor.next()).toEqual({
      done: true,
      value: { success: false },
    });
  });

  it.for([
    ['the address localhost resolves to', (first: string) => first],
    [
      'the other loopback',
      (first: string) => (first === '::1' ? '127.0.0.1' : '::1'),
    ],
  ] as const)(
    'moves to a free port when another server takes the port on %s',
    async ([, pickHost], { skip }) => {
      const port = await getFreePort();
      const otherHost = pickHost((await lookup('localhost')).address);
      const other = createHttpServer((_, res) => res.end('other server'));
      try {
        await new Promise<void>((resolve, reject) =>
          other.once('error', reject).listen(port, otherHost, resolve)
        );
      } catch (e) {
        if (e.code === 'EADDRNOTAVAIL') skip();
        throw e;
      }

      try {
        // Taken after the other server binds, so it can't be the same port
        const retryPort = await getFreePort();
        portChecks.push(port, retryPort);
        const executor = serve({ host: 'localhost', port });

        expect((await executor.next()).value).toEqual({
          success: true,
          baseUrl: `http://localhost:${retryPort}/`,
        });
        const otherHostUrl = isIPv6(otherHost) ? `[${otherHost}]` : otherHost;
        for (const url of [
          `http://localhost:${retryPort}/`,
          `http://${otherHostUrl}:${retryPort}/`,
        ]) {
          expect(await getText(url)).toBe('<html></html>');
        }
      } finally {
        await close(other);
      }
    }
  );
});
