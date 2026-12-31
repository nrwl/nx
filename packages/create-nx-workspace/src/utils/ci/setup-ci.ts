import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import ora from 'ora';

import { execAndWait } from '../child-process-utils';
import { CnwError } from '../error-utils';
import { getPackageManagerCommand, PackageManager } from '../package-manager';

export async function setupCI(
  directory: string,
  ci: string,
  packageManager: PackageManager
) {
  const ciSpinner = ora(`Generating CI workflow`).start();
  try {
    if (ci === 'nx-cloud') {
      await generateNxCloudCI(directory);
    } else {
      const pmc = getPackageManagerCommand(packageManager);
      await execAndWait(
        `${pmc.exec} nx g @nx/workspace:ci-workflow --ci=${ci} --useRunMany=true`,
        directory
      );
    }
    ciSpinner.succeed('CI workflow has been generated successfully');
  } catch (e) {
    ciSpinner.fail();
    const message = e instanceof Error ? e.message : String(e);
    throw new CnwError(
      'CI_WORKFLOW_FAILED',
      `Failed to generate CI workflow: ${message}`
    );
  } finally {
    ciSpinner.stop();
  }
}

async function generateNxCloudCI(directory: string) {
  const fromWorkspace = createRequire(resolve(directory, 'package.json'));
  let collection: string;
  try {
    collection = fromWorkspace.resolve('@nx/workspace/generators.json');
  } catch {
    // Some starters get @nx/workspace through @nx/js. With hoisting off,
    // only @nx/js can resolve its dependency.
    const fromJs = createRequire(fromWorkspace.resolve('@nx/js/package.json'));
    collection = fromJs.resolve('@nx/workspace/generators.json');
  }

  // Pass the absolute path as a single argument, including in paths with spaces.
  await promisify(execFile)(
    process.execPath,
    [
      fromWorkspace.resolve('nx/bin/nx.js'),
      'generate',
      `${collection}:ci-workflow`,
      '--ci=nx-cloud',
      '--no-interactive',
    ],
    { cwd: directory, env: { ...process.env, NX_DAEMON: 'false' } }
  );

  // Published starters can pin an older @nx/workspace generator that adds
  // three extra workers. Only strip its default from the generated pipeline.
  const path = resolve(directory, '.nx/pipelines/ci.yaml');
  const pipeline = readFileSync(path, 'utf-8');
  if (pipeline.includes('worker-templates:')) {
    const { removeLegacyWorkers } = await import('./remove-legacy-workers.js');
    const updated = removeLegacyWorkers(pipeline);
    if (updated !== pipeline) {
      writeFileSync(path, updated);
    }
  }
}
