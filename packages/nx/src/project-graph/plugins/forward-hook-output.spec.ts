import type { EmitLogLevel } from '../../daemon/message-types/streaming-messages';
import { forwardHookOutput } from './forward-hook-output';

describe('forwardHookOutput', () => {
  let emitted: Array<[level: EmitLogLevel, message: string]>;
  let stdoutWrite: ReturnType<typeof vi.spyOn>;
  let stderrWrite: ReturnType<typeof vi.spyOn>;
  const emitLog = (level: EmitLogLevel, message: string) => {
    emitted.push([level, message]);
  };

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => (resolve = res));
    return { promise, resolve };
  }

  beforeEach(() => {
    emitted = [];
    stdoutWrite = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits each line the hook writes, by stream', async () => {
    await forwardHookOutput(emitLog, async () => {
      process.stdout.write('first\nsecond\n');
      process.stderr.write('failed\n');
      await Promise.resolve();
      process.stdout.write('third\n');
    });

    expect(emitted).toEqual([
      ['log', 'first'],
      ['log', 'second'],
      ['error', 'failed'],
      ['log', 'third'],
    ]);
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it('joins partial writes and emits an unfinished line when the hook settles', async () => {
    await forwardHookOutput(emitLog, () => {
      process.stdout.write('one ');
      process.stdout.write('line\nno newline');
      process.stderr.write('warning');
    });

    expect(emitted).toEqual([
      ['log', 'one line'],
      ['log', 'no newline'],
      ['error', 'warning'],
    ]);
  });

  it('emits an unfinished line before it settles', async () => {
    const order: string[] = [];

    await forwardHookOutput(
      (_: EmitLogLevel, message: string) => order.push(message),
      () => {
        process.stdout.write('no newline');
      }
    ).then(() => order.push('settled'));

    expect(order).toEqual(['no newline', 'settled']);
  });

  it('decodes a string by the encoding of the write', async () => {
    await forwardHookOutput(emitLog, () => {
      process.stdout.write('6869', 'hex');
    });

    expect(emitted).toEqual([['log', 'hi']]);
  });

  it('emits a character that the hook left unfinished as the stream shows it', async () => {
    await forwardHookOutput(emitLog, () => {
      process.stdout.write(Buffer.from('€').subarray(0, 1));
    });

    expect(emitted).toEqual([['log', '\ufffd']]);
  });

  it('decodes a character split across two buffers of one stream', async () => {
    const euro = Buffer.from('€\n');

    await forwardHookOutput(emitLog, () => {
      process.stdout.write(euro.subarray(0, 1));
      process.stderr.write(Buffer.from('between\n'));
      process.stdout.write(euro.subarray(1));
    });

    expect(emitted).toEqual([
      ['error', 'between'],
      ['log', '€'],
    ]);
  });

  it('answers a write as the stream does', async () => {
    const withEncoding = vi.fn();
    const withoutEncoding = vi.fn();
    let accepted: boolean;
    let calledBeforeWriteReturned: boolean;

    await forwardHookOutput(emitLog, async () => {
      accepted = process.stdout.write('a\n', 'utf8', withEncoding);
      process.stderr.write('b\n', withoutEncoding);
      calledBeforeWriteReturned = withEncoding.mock.calls.length > 0;
      await new Promise((resolve) => setImmediate(resolve));
    });

    expect(accepted).toBe(true);
    expect(calledBeforeWriteReturned).toBe(false);
    expect(withEncoding).toHaveBeenCalledTimes(1);
    expect(withoutEncoding).toHaveBeenCalledTimes(1);
  });

  it('returns the result of the hook', async () => {
    await expect(
      forwardHookOutput(emitLog, async () => 'result')
    ).resolves.toBe('result');
  });

  it('emits what a failing hook wrote and restores the streams', async () => {
    await expect(
      forwardHookOutput(emitLog, async () => {
        process.stdout.write('before the error');
        throw new Error('hook failed');
      })
    ).rejects.toThrow('hook failed');

    expect(emitted).toEqual([['log', 'before the error']]);
    expect(process.stdout.write).toBe(stdoutWrite);
    expect(process.stderr.write).toBe(stderrWrite);
  });

  it('keeps the output of hooks that run at the same time apart', async () => {
    const otherEmitted: string[] = [];
    const firstWrote = deferred();
    const secondWrote = deferred();

    await Promise.all([
      forwardHookOutput(emitLog, async () => {
        process.stdout.write('first hook, ');
        firstWrote.resolve();
        await secondWrote.promise;
        process.stdout.write('first hook\n');
      }),
      forwardHookOutput(
        (_: EmitLogLevel, message: string) => otherEmitted.push(message),
        async () => {
          await firstWrote.promise;
          process.stdout.write('second hook\n');
          secondWrote.resolve();
        }
      ),
    ]);

    expect(emitted).toEqual([['log', 'first hook, first hook']]);
    expect(otherEmitted).toEqual(['second hook']);
    expect(process.stdout.write).toBe(stdoutWrite);
  });

  it('leaves writes from outside the hook alone', async () => {
    const hookStarted = deferred();
    const outsideWrote = deferred();

    const hook = forwardHookOutput(emitLog, async () => {
      hookStarted.resolve();
      await outsideWrote.promise;
    });
    await hookStarted.promise;
    process.stdout.write('daemon log line\n');
    outsideWrote.resolve();
    await hook;

    expect(emitted).toEqual([]);
    expect(stdoutWrite).toHaveBeenCalledWith('daemon log line\n');
    expect(stdoutWrite.mock.contexts).toEqual([process.stdout]);
  });

  it('does not forward what emitLog itself writes', async () => {
    await forwardHookOutput(
      (level: EmitLogLevel, message: string) => {
        emitLog(level, message);
        process.stdout.write(`sent ${message}\n`);
      },
      () => {
        process.stdout.write('hello\n');
      }
    );

    expect(emitted).toEqual([['log', 'hello']]);
    expect(stdoutWrite).toHaveBeenCalledWith('sent hello\n');
  });

  it('leaves a write alone after its hook settled, while another hook runs', async () => {
    const firstSettled = deferred();
    const wroteLate = deferred();

    await forwardHookOutput(emitLog, () => {
      void firstSettled.promise.then(() => {
        process.stdout.write('late\n');
        wroteLate.resolve();
      });
    });
    const second = forwardHookOutput(emitLog, () => wroteLate.promise);
    firstSettled.resolve();
    await second;

    expect(emitted).toEqual([]);
    expect(stdoutWrite).toHaveBeenCalledWith('late\n');
  });
});
