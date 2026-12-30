#!/usr/bin/env node

import { spawn } from 'child_process';
import { accessSync, constants } from 'fs';
import { assertSupportedPlatform } from '../src/native-bindings/assert-supported-platform';
import { output } from '../src/utils/output';

/** Runs the native `nx` binary with the native experiments on. */
async function main() {
  assertSupportedPlatform();
  const { nxBinaryPath } = await import('../src/native-bindings/index.js');
  if (!nxBinaryPath) {
    output.error({
      title: 'This installation of Nx has no native CLI',
      bodyLines: [
        `No \`nx\` binary was found for ${process.platform} ${process.arch}.`,
        'Run `nx` instead of `nxrs`.',
      ],
    });
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const env = {
    ...process.env,
    NX_NATIVE_EXPERIMENT: 'true',
    NX_NODE_BIN: process.env.NX_NODE_BIN || process.execPath,
  };
  // On Windows `execve` only warns and throws.
  if (process.platform !== 'win32') {
    try {
      // Node 22 to 24 abort when `execve` fails.
      accessSync(nxBinaryPath, constants.X_OK);
      // The binary takes over this process, so signals go straight to it.
      process.execve?.(nxBinaryPath, [nxBinaryPath, ...args], env);
    } catch {
      // Spawning it below reports the error.
    }
  }

  // The terminal sends Ctrl+C to the child too, which decides when to exit.
  process.on('SIGINT', () => {});
  // Registered before the spawn, so no signal can end this process alone.
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  const child = spawn(nxBinaryPath, args, {
    stdio: 'inherit',
    windowsHide: true,
    env,
  });
  child.on('error', (error) => {
    output.error({
      title: 'Could not start the native Nx CLI',
      bodyLines: [error.message],
    });
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
}

main();
