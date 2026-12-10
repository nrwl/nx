import { logger } from '@nx/devkit/utils';
import { type ExecutorContext } from '@nx/devkit/executors';
import {
  type FileLock,
  IS_WASM,
  openUserLock,
} from '@nx/devkit/internals/utils';
import { runCommandsExecutor } from '@nx/devkit/internals/executors';
import type { Schema } from './schema';

export async function installBinaryExecutor(
  _options: Schema,
  context: ExecutorContext
): Promise<{ success: boolean }> {
  // `cypress install` ignores it and would download a binary no test runs.
  if (readCypressEnv('CYPRESS_RUN_BINARY')) {
    logger.info(
      'Skipping the Cypress binary install: CYPRESS_RUN_BINARY is set.'
    );
    return { success: true };
  }

  const { projectName } = context;
  if (!projectName) {
    throw new Error(
      'The "@nx/cypress:install-binary" executor must be run for a project.'
    );
  }
  const projectRoot = context.projectsConfigurations.projects[projectName].root;

  const lock = IS_WASM ? null : openInstallLock();
  if (lock && !lock.tryLock()) {
    logger.info('Waiting for another Cypress binary install to finish...');
    do {
      await lock.wait();
    } while (!lock.tryLock());
  }

  try {
    // Runs through run-commands, like the test targets' `cypress run`, so both
    // look up the `cypress` binary the same way.
    const { success } = await runCommandsExecutor(
      {
        command: 'cypress install',
        cwd: projectRoot,
        streamOutput: true,
        __unparsed__: [],
      },
      context
    );
    if (!success) {
      logger.error(
        '\nThe Cypress binary install failed. To skip the install on this machine, set CYPRESS_INSTALL_BINARY=0. To stop inferring it, set "installBinary": false in the @nx/cypress/plugin options in nx.json.'
      );
    }
    return { success };
  } finally {
    lock?.unlock();
  }
}

export default installBinaryExecutor;

// Installs take turns through this lock: a Cypress install deletes the version
// folder before it unzips into it, and Cypress doesn't lock it.
function openInstallLock(): FileLock | null {
  const { lock, problems } = openUserLock('cypress-install.lock');
  if (!lock) {
    logger.warn(
      `Installing the Cypress binary without waiting for other installs: ${problems.join(
        '; '
      )}.`
    );
  }
  return lock;
}

// Mirrors Cypress's `util.getEnv`, which falls back to npm config variables.
function readCypressEnv(name: string): string | undefined {
  for (const key of [
    name,
    `npm_config_${name}`,
    `npm_config_${name.toLowerCase()}`,
    `npm_package_config_${name}`,
  ]) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      return process.env[key];
    }
  }
  return undefined;
}
