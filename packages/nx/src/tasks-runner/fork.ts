import { fork, Serializable } from 'child_process';
import { join } from 'path';
import { PseudoIPCClient } from './pseudo-ipc';
import { signalToCode } from '../utils/exit-codes';

const pseudoIPCPath = process.env['NX_PSEUDO_IPC_PATH'];
const forkId = process.env['NX_PSEUDO_IPC_FORK_ID'];
delete process.env['NX_PSEUDO_IPC_PATH'];
delete process.env['NX_PSEUDO_IPC_FORK_ID'];
if (!pseudoIPCPath || !forkId) {
  throw new Error('NX_PSEUDO_IPC_PATH and NX_PSEUDO_IPC_FORK_ID must be set');
}

let script = join(__dirname, '../../bin/run-executor.js');
let execArgv: string[] | undefined;
if (process.env['NX_PSEUDO_TERMINAL_EXEC_ARGV']) {
  execArgv = process.env['NX_PSEUDO_TERMINAL_EXEC_ARGV'].split('|');
  delete process.env['NX_PSEUDO_TERMINAL_EXEC_ARGV'];
}
// The native orchestrator's Windows forks: `fork.js ...execArgv script`
const forNative = process.argv.length > 2;
if (forNative) {
  script = process.argv[process.argv.length - 1];
  execArgv = process.argv.slice(2, -1);
}

const childProcess = fork(script, {
  windowsHide: true,
  stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  env: process.env,
  execArgv,
});

const pseudoIPC = new PseudoIPCClient(pseudoIPCPath);

let disconnected = false;
let childExit: number | null = null;
let ended = false;
// Once what the child sent is written, as its exit code
function end(code: number) {
  if (ended) return;
  ended = true;
  pseudoIPC.end(() =>
    process.exit(interrupted ? signalToCode('SIGINT') : code)
  );
}

pseudoIPC.onMessageFromParent(
  forkId,
  (message) => {
    if (childProcess.connected) childProcess.send(message);
  },
  () => {
    // IPC connection closed; a disconnected child runs on until it exits
    if (disconnected) return;
    cleanup();
    process.exit(0);
  },
  (e) => {
    // IPC connection error
    if (disconnected) return;
    cleanup();
    if (forNative) {
      console.error(`Nx could not reach the task's parent: ${e.message}`);
    }
    process.exit(forNative ? 1 : 0);
  },
  () => {
    disconnected = true;
    if (childProcess.connected) childProcess.disconnect();
    // A grandchild can hold the channel open past the child's exit
    if (childExit !== null) end(childExit);
  }
);

pseudoIPC.notifyChildIsReady(forkId);

process.on('message', (message: Serializable) => {
  pseudoIPC.sendMessageToParent(message);
});

if (forNative) {
  childProcess.on('message', (message) => {
    pseudoIPC.sendMessageToParent(message);
  });
  // After the channel closes, so the child's last messages reach the parent
  childProcess.on('close', (code, signal) => end(code ?? signalToCode(signal)));
  childProcess.on('exit', (code, signal) => {
    const exit = (childExit = code ?? signalToCode(signal));
    if (disconnected) end(exit);
    // A grandchild can hold the channel open: as Rust's `DRAIN_AFTER_EXIT`
    else setTimeout(() => end(exit), 1000);
  });
} else {
  childProcess.on('exit', (code, signal) => {
    cleanup();
    if (code === null) code = signalToCode(signal);
    process.exit(code);
  });
}

let isCleaningUp = false;
function cleanup() {
  if (isCleaningUp) {
    return;
  }
  isCleaningUp = true;

  // Kill child process if still running
  if (childProcess && !childProcess.killed) {
    childProcess.kill('SIGTERM');
  }

  // Close IPC connection
  try {
    pseudoIPC.close();
  } catch {
    // Ignore errors when closing, connection might already be broken
  }
}

// Terminate the child process when exiting
process.on('exit', () => {
  cleanup();
});
// The native orchestrator lets its child decide how Ctrl-C ends it, then
// reports 130: Windows' Ctrl-C exit status would read as 1
let interrupted = false;
process.on('SIGINT', () => {
  if (forNative) {
    interrupted = true;
    return;
  }
  cleanup();
  process.exit(signalToCode('SIGINT'));
});
process.on('SIGTERM', () => {
  cleanup();
});
process.on('SIGHUP', () => {
  cleanup();
});
