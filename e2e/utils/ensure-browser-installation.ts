import { spawnSync } from 'node:child_process';
import { homedir } from 'os';
import { join } from 'path';
import { FileLock } from 'nx/src/native';
import { tmpProjPath } from './create-project-utils';
import { e2eConsoleLogger } from './log-utils';
import { isVerbose } from './get-env-info';

// Cypress unzips into one cache directory per user, and a second install clears
// that directory while the first is still unzipping into it. The lock lives in
// the home directory so another user can't block or hold it.
// scripts/e2e-browser-install.mjs takes the same lock.
const LOCK_DIR = join(homedir(), '.cache', 'nx-e2e-locks');
const CYPRESS_LOCK_FILE = join(LOCK_DIR, 'cypress-install.lock');

/**
 * `fn` must stay synchronous: if it awaited, a second caller in the same process
 * would block the thread in `lock()` and the holder could never release it.
 */
function withInstallLock(lockFile: string, toolName: string, fn: () => void) {
  const lock = new FileLock(lockFile);
  if (!lock.tryLock()) {
    e2eConsoleLogger(
      `Process ${process.pid} waiting for another ${toolName} installation...`
    );
    lock.lock();
  }
  try {
    fn();
  } finally {
    lock.unlock();
  }
}

export async function ensureCypressInstallation() {
  // Nothing runs Cypress unless e2e tests are enabled, so pulling the binary
  // here would download and unzip ~100MB that no test is going to use.
  if (process.env.NX_E2E_RUN_E2E !== 'true') {
    return;
  }

  withInstallLock(CYPRESS_LOCK_FILE, 'Cypress', () => {
    // No-op when the binary is installed. `cypress run` smoke-tests it on first
    // use, so this skips `cypress verify`, which always reruns that test.
    // One pipe for both streams keeps the output in the order it was printed.
    const { status, signal, error, stdout } = spawnSync(
      'npx cypress install 2>&1',
      {
        shell: true,
        encoding: 'utf-8',
        cwd: tmpProjPath(),
        // Workspace installs skip the binary, so this call installs it from the
        // developer's source that global-setup.ts saved, or from the default.
        env: {
          ...process.env,
          CYPRESS_INSTALL_BINARY: process.env.NX_E2E_CYPRESS_INSTALL_BINARY,
        },
      }
    );
    // Cypress prints its binary source, which can be a URL with credentials.
    const output = redactUrlCredentials(stdout ?? '');
    if (status !== 0) {
      const reason = error?.message ?? `exit code ${status ?? signal}`;
      e2eConsoleLogger(`Failed to install Cypress (${reason}):`, output);
      throw new Error(`Failed to install Cypress (${reason}).`);
    }
    if (isVerbose()) {
      process.stdout.write(output);
    }
  });
}

function redactUrlCredentials(text: string) {
  return text
    .replace(/(https?:\/\/)[^\s/?#]*@/gi, '$1***@')
    .replace(/(https?:\/\/[^\s?#]*)\?[^\s#]*/gi, '$1?***');
}
