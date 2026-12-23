import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import ora from 'ora';

import { CnwError } from '../error-utils';
import type { NxCloud } from '../nx/nx-cloud';

export async function setupCI(
  directory: string,
  ci: Exclude<NxCloud, 'skip' | 'yes'>,
  defaultBase: string
) {
  const ciSpinner = ora(`Generating CI workflow`).start();
  try {
    await generateCIWorkflow(directory, ci, defaultBase);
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

async function generateCIWorkflow(
  directory: string,
  ci: string,
  defaultBase: string
) {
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

  // Published generators read init.defaultBranch before git init runs.
  // Append a process-local override without replacing the caller's Git config.
  const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  await promisify(execFile)(
    process.execPath,
    [
      fromWorkspace.resolve('nx/bin/nx.js'),
      'generate',
      `${collection}:ci-workflow`,
      `--ci=${ci}`,
      ...(ci === 'nx-cloud' ? [] : ['--useRunMany=true']),
      '--no-interactive',
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        NX_DAEMON: 'false',
        GIT_CONFIG_COUNT: String(index + 1),
        [`GIT_CONFIG_KEY_${index}`]: 'init.defaultBranch',
        [`GIT_CONFIG_VALUE_${index}`]: defaultBase,
      },
    }
  );

  if (ci !== 'nx-cloud') return;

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
