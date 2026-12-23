import {
  ensureTerminalLineStart,
  flushTerminalAtExit,
  noteTerminalLineStart,
  terminalAtLineStart,
  writeTerminal,
} from '../native-bindings';
import { output } from '../utils/output';

// Process-wide, as the writes it swaps are: an agent's runs overlap
const sharedTerminal: {
  owners: number;
  ready: Promise<void>;
  /** JS's writes routed to the queue */
  writes: number;
  saved?: {
    stdout: typeof process.stdout.write;
    stderr: typeof process.stderr.write;
    routed: [typeof process.stdout.write, typeof process.stderr.write];
  };
} = { owners: 0, ready: Promise.resolve(), writes: 0 };

const flushTerminalOnExit = () => flushTerminalAtExit();

function routeTo(stderr: boolean) {
  return ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    sharedTerminal.writes++;
    writeTerminal(
      typeof chunk !== 'string'
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : typeof encoding === 'string' && Buffer.isEncoding(encoding)
          ? Buffer.from(chunk, encoding)
          : chunk,
      stderr
    );
    if (done) process.nextTick(done);
    return true;
  }) as typeof process.stdout.write;
}

/** @internal Routes JS's writes into Rust's queue for the first owner */
export function shareTerminal(): Promise<void> {
  if (sharedTerminal.owners++ === 0) {
    sharedTerminal.ready = output.drain().then(() => {
      if (sharedTerminal.owners === 0 || sharedTerminal.saved) return;
      sharedTerminal.saved = {
        stdout: process.stdout.write,
        stderr: process.stderr.write,
        routed: [routeTo(false), routeTo(true)],
      };
      [process.stdout.write, process.stderr.write] =
        sharedTerminal.saved.routed;
      noteTerminalLineStart(output.atLineStart);
      output.lineStartDelegate = ensureTerminalLineStart;
      process.on('exit', flushTerminalOnExit);
    });
  }
  return sharedTerminal.ready;
}

/** @internal Gives JS its writes back once the last owner lets go */
export async function unshareTerminal() {
  if (sharedTerminal.owners === 0 || --sharedTerminal.owners > 0) return;
  const saved = sharedTerminal.saved;
  if (!saved) return;
  // Once the queue holds none of JS's writes, so none is overtaken
  let writes: number;
  let atLineStart: boolean;
  do {
    writes = sharedTerminal.writes;
    atLineStart = await terminalAtLineStart();
  } while (writes !== sharedTerminal.writes);
  // Shared again meanwhile, or given back by an unshare that overlapped
  if (sharedTerminal.owners > 0 || sharedTerminal.saved !== saved) return;
  output.atLineStart = atLineStart;
  // A write someone swapped in since, such as the Ctrl-C no-op, stays
  if (process.stdout.write === saved.routed[0])
    process.stdout.write = saved.stdout;
  if (process.stderr.write === saved.routed[1])
    process.stderr.write = saved.stderr;
  output.lineStartDelegate = undefined;
  process.off('exit', flushTerminalOnExit);
  sharedTerminal.saved = undefined;
}
