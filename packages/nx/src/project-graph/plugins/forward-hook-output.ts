import { AsyncLocalStorage } from 'node:async_hooks';
import { StringDecoder } from 'node:string_decoder';
import type { EmitLogLevel } from '../../daemon/message-types/streaming-messages';

type EmitLog = (level: EmitLogLevel, message: string) => void;

class HookOutput {
  closed = false;
  private readonly streams = {
    log: { decoder: new StringDecoder('utf8'), partialLine: '' },
    error: { decoder: new StringDecoder('utf8'), partialLine: '' },
  };

  constructor(private readonly emitLog: EmitLog) {}

  write(level: 'log' | 'error', chunk: Uint8Array) {
    const stream = this.streams[level];
    const text = stream.decoder.write(chunk);
    const lines = (stream.partialLine + text).split('\n');
    stream.partialLine = lines.pop()!;
    for (const line of lines) {
      this.emit(level, line);
    }
  }

  close() {
    this.closed = true;
    for (const level of ['log', 'error'] as const) {
      const stream = this.streams[level];
      const rest = stream.partialLine + stream.decoder.end();
      if (rest) {
        this.emit(level, rest);
      }
    }
  }

  // Runs outside the hook's async context, so that a write by emitLog itself
  // is not forwarded again.
  private emit(level: 'log' | 'error', message: string) {
    activeHookOutput.run(undefined, () => this.emitLog(level, message));
  }
}

const activeHookOutput = new AsyncLocalStorage<HookOutput | undefined>();
let runningHooks = 0;
let restoreWrites: Array<() => void> = [];

function forwardWrites(stream: NodeJS.WriteStream, level: 'log' | 'error') {
  const write = stream.write;
  stream.write = ((...args: any[]) => {
    const output = activeHookOutput.getStore();
    if (!output || output.closed) {
      return Reflect.apply(write, stream, args);
    }
    const [chunk, encoding] = args;
    output.write(
      level,
      typeof chunk === 'string'
        ? Buffer.from(
            chunk,
            typeof encoding === 'string'
              ? (encoding as BufferEncoding)
              : undefined
          )
        : chunk
    );
    const callback = args.find((arg) => typeof arg === 'function');
    if (callback) {
      process.nextTick(callback);
    }
    return true;
  }) as typeof stream.write;
  return () => {
    stream.write = write;
  };
}

/**
 * Runs a plugin hook and passes each line it writes to stdout and stderr
 * to `emitLog`, instead of writing it to the streams of this process.
 * Only writes made from the hook's own async context are forwarded, so
 * hooks that run at the same time keep their own output. A line without
 * a trailing newline is emitted when the hook settles.
 */
export async function forwardHookOutput<T>(
  emitLog: EmitLog,
  hook: () => T | Promise<T>
): Promise<T> {
  const output = new HookOutput(emitLog);
  if (runningHooks++ === 0) {
    restoreWrites = [
      forwardWrites(process.stdout, 'log'),
      forwardWrites(process.stderr, 'error'),
    ];
  }
  try {
    return await activeHookOutput.run(output, hook);
  } finally {
    if (--runningHooks === 0) {
      restoreWrites.forEach((restore) => restore());
    }
    output.close();
  }
}
