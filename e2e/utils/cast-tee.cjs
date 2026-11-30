// Runs NX_E2E_TEE_COMMAND in a shell, passing its output through and appending
// each chunk as [epochMs, data] to NX_E2E_TEE_FILE. Used by execSyncRecorded in
// cast-recorder.ts, since execSync only returns output at exit.
// With NX_E2E_TEE_TTY=true the command runs in a pseudo-terminal instead, so it
// prints what a real terminal shows; stdout and stderr then arrive merged, and
// callers get the screen text (see createScreen).
const { spawn } = require('child_process');
const { appendFileSync } = require('fs');
const { StringDecoder } = require('string_decoder');

const {
  NX_E2E_TEE_COMMAND: command,
  NX_E2E_TEE_FILE: file,
  NX_E2E_TEE_TTY: tty,
  ...env
} = process.env;

const record = (data) =>
  appendFileSync(file, JSON.stringify([Date.now(), data]) + '\n');

// Like nx's PseudoTerminal.isSupported(): Windows PTYs mangle control characters.
if (tty === 'true' && process.platform !== 'win32') {
  runInPty();
} else {
  runPiped();
}

function runPiped() {
  const child = spawn(command, {
    shell: true,
    env,
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  for (const [from, to] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    const decoder = new StringDecoder('utf8');
    from.on('data', (chunk) => {
      to.write(chunk);
      const data = decoder.write(chunk);
      if (data) record(data);
    });
  }

  forwardSignals((signal) => child.kill(signal));

  child.on('close', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code ?? 1;
    }
  });
}

function runInPty() {
  const { RustPseudoTerminal } = require('nx/src/native');
  const { messageToCode } = require('nx/src/utils/exit-codes');

  // Most CLIs skip prompts when stdin isn't a terminal.
  const child = new RustPseudoTerminal().runCommand(
    `(${command}) < /dev/null`,
    process.cwd(),
    // CLIs that check stdout (e.g. Angular's) skip prompts under CI, as on real
    // CI. npm hides its progress under CI unless asked.
    {
      CI: 'true',
      TERM: 'xterm-256color',
      npm_config_progress: 'true',
      ...env,
    },
    undefined,
    true // quiet: the PTY would otherwise also print to this process's stdout
  );
  const screen = createScreen();
  let lastOutput = Date.now();
  child.onOutput((data, isCommandHeader) => {
    if (isCommandHeader) return;
    lastOutput = Date.now();
    record(data);
    screen.write(data);
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      child.kill(signal);
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
  // On macOS and Linux the exit can arrive before the last output, so wait for
  // the output to settle. Exits instead of child.cleanup(), which logs a warning.
  child.onExit(async (message) => {
    const exitedAt = Date.now();
    while (Date.now() - lastOutput < 100 && Date.now() - exitedAt < 2000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    screen.end(() => process.exit(messageToCode(message)));
  });
}

// Callers get the text left on screen rather than the raw output, so spinners
// show their last frame and long lines are unwrapped. Lines that scroll off the
// screen can't change anymore and are passed on right away, since execSync drops
// what is written after a timeout.
function createScreen() {
  const { Terminal } = require('@xterm/headless');
  // The size the pseudo-terminal reports without a parent terminal.
  const term = new Terminal({
    cols: 80,
    rows: 24,
    scrollback: 1_000_000,
    allowProposedApi: true,
  });
  const buffer = term.buffer.active;
  let passedOn = 0;
  const passOn = (upTo) => {
    let text = '';
    for (let i = passedOn; i < upTo; i++) {
      text += buffer.getLine(i).translateToString();
      const next = buffer.getLine(i + 1);
      if (!next?.isWrapped || i + 1 === upTo) text = text.trimEnd() + '\n';
    }
    passedOn = upTo;
    if (text) process.stdout.write(text);
  };
  return {
    write(data) {
      term.write(data, () => {
        // Keep a line whose wrapped rest is still on screen.
        let upTo = buffer.baseY;
        while (upTo > passedOn && buffer.getLine(upTo)?.isWrapped) upTo--;
        passOn(upTo);
      });
    },
    end(done) {
      term.write('', () => {
        let last = buffer.length;
        while (
          last > passedOn &&
          !buffer.getLine(last - 1).translateToString(true)
        )
          last--;
        passOn(last);
        process.stdout.write('', done);
      });
    },
  };
}

// execSync's timeout kills this process, not the command, so pass it on.
function forwardSignals(kill) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      kill(signal);
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  }
}
