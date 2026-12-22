#!/usr/bin/env node

import { spawn } from 'child_process';
import { assertSupportedPlatform } from '../src/native/assert-supported-platform';
import { output } from '../src/utils/output';

/** Runs the native `nx` binary with the native experiments on. */
async function main() {
  assertSupportedPlatform();
  const { nxBinaryPath } = await import('../src/native/index.js');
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
  const env = { ...process.env, NX_NATIVE_EXPERIMENT: 'true' };
  try {
    // The binary takes over this process, so signals go straight to it.
    process.execve?.(nxBinaryPath, [nxBinaryPath, ...args], env);
  } catch {
    // Spawning it below reports why it cannot run.
  }

  // Windows, Bun and older Node versions have no `execve`.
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

  // The terminal sends Ctrl+C to the child too, which decides when to exit.
  process.on('SIGINT', () => {});
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => child.kill(signal));
  }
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
