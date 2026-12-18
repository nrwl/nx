import { connect, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { TempFs } from '../../../internal-testing-utils/temp-fs';
import { setIoTimeout } from './io-timeout';

describe('setIoTimeout', () => {
  let fs: TempFs;
  let server: Server | undefined;

  beforeEach(() => {
    fs = new TempFs('io-timeout');
  });

  afterEach(() => {
    server?.close();
    fs.cleanup();
  });

  it('counts a connection made while the event loop was blocked', async () => {
    const path =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\nx-io-timeout-${process.pid}`
        : join(fs.tempDir, 's.sock');
    const onTimeout = vi.fn();
    const connected = new Promise<void>((resolve) => {
      server = createServer((socket) => {
        timeout.clear();
        socket.destroy();
        resolve();
      });
    });
    await new Promise<void>((resolve) => server!.listen(path, resolve));
    const timeout = setIoTimeout(20, onTimeout);

    connect(path).on('error', () => {});
    const until = Date.now() + 60;
    while (Date.now() < until);

    await connected;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('times out when nothing clears it', async () => {
    await new Promise<void>((resolve) => setIoTimeout(5, resolve));
  });
});
