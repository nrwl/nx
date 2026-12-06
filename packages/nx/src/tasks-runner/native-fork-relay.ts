/**
 * Started by the native task orchestrator on Windows, where Rust cannot hand a
 * child Node's IPC channel. Forks the script that ends its argv, with the exec
 * args before it, and carries its messages as JSON lines over the two named
 * pipes its env names, as Node's own channel carries them on fd 3 elsewhere.
 */
import { ChildProcess, fork } from 'child_process';
import { connect, Socket } from 'net';
import { signalToCode } from '../utils/exit-codes';

export const TO_PARENT_ENV = 'NX_FORK_RELAY_TO_PARENT';
export const TO_CHILD_ENV = 'NX_FORK_RELAY_TO_CHILD';

export function relayFork(
  argv: string[],
  toParent: Socket,
  toChild: Socket,
  exit: (code: number) => void
): ChildProcess {
  const script = argv[argv.length - 1];
  const child = fork(script, [], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    execArgv: argv.slice(0, -1),
  });
  let ended = false;
  const end = (code: number) => {
    if (ended) return;
    ended = true;
    if (toParent.destroyed) exit(code);
    else toParent.end(() => exit(code));
  };
  const failed = (socket: Socket) => {
    let connected = false;
    socket.once('connect', () => (connected = true));
    // Once connected, the parent going away ends nothing: it kills the tree
    socket.on('error', (e) => {
      if (connected) return;
      console.error(`Nx could not reach the task's parent: ${e.message}`);
      child.kill();
      end(1);
    });
  };
  failed(toParent);
  failed(toChild);

  child.on('message', (message) => {
    if (!toParent.destroyed) toParent.write(`${JSON.stringify(message)}\n`);
  });
  // Lines end at '\n' alone, as Node's channel reads them
  let buffered = '';
  toChild.setEncoding('utf8');
  toChild.on('data', (chunk: string) => {
    // Splits only the chunk: a large message comes in many
    const lines = chunk.split('\n');
    lines[0] = buffered + lines[0];
    buffered = lines.pop()!;
    for (const line of lines) {
      if (child.connected) child.send(JSON.parse(line));
    }
  });
  let disconnected = false;
  toChild.on('end', () => {
    if (!child.connected) return;
    disconnected = true;
    child.disconnect();
    // It exited before its channel closed, and no 'close' follows
    if (child.exitCode !== null || child.signalCode !== null) {
      end(child.exitCode ?? signalToCode(child.signalCode));
    }
  });
  // After its channel closes, so every message it sent is passed on. Node
  // emits no 'close' after a disconnect asked for here.
  child.on('close', (code, signal) => end(code ?? signalToCode(signal)));
  child.on('exit', (code, signal) => {
    if (disconnected) end(code ?? signalToCode(signal));
  });
  return child;
}

if (require.main === module) {
  const toParentPath = process.env[TO_PARENT_ENV];
  const toChildPath = process.env[TO_CHILD_ENV];
  if (!toParentPath || !toChildPath) {
    throw new Error(`${TO_PARENT_ENV} and ${TO_CHILD_ENV} must be set`);
  }
  delete process.env[TO_PARENT_ENV];
  delete process.env[TO_CHILD_ENV];
  const toParent = connect(toParentPath);
  const toChild = connect(toChildPath);
  // The child decides how Ctrl-C ends it. Like `fork.js`, the fork then
  // reports 130: Windows' Ctrl-C exit status would read as 1.
  let interrupted = false;
  process.on('SIGINT', () => (interrupted = true));
  relayFork(process.argv.slice(2), toParent, toChild, (code) =>
    process.exit(interrupted ? signalToCode('SIGINT') : code)
  );
}
