// Runs NX_E2E_TEE_COMMAND in a shell, passing its output through unchanged and
// appending each chunk as [epochMs, data] to NX_E2E_TEE_FILE. Used by
// execSyncRecorded in cast-recorder.ts, since execSync only returns output at exit.
const { spawn } = require('child_process');
const { appendFileSync } = require('fs');
const { StringDecoder } = require('string_decoder');

const {
  NX_E2E_TEE_COMMAND: command,
  NX_E2E_TEE_FILE: file,
  ...env
} = process.env;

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
    if (data) appendFileSync(file, JSON.stringify([Date.now(), data]) + '\n');
  });
}

// execSync's timeout kills this process, not the command, so pass it on.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    child.kill(signal);
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  });
}

child.on('close', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code ?? 1;
  }
});
