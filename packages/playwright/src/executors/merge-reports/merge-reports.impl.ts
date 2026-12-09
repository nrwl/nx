import { getInstalledPackageVersion } from '@nx/devkit/internals/utils';
import { loadConfigFile } from '@nx/devkit/internals/graph-plugins';
import { getPackageManagerCommand } from '@nx/devkit/workspace';
import { output } from '@nx/devkit/utils';
import { type ExecutorContext } from '@nx/devkit/executors';
import type { PlaywrightTestConfig } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { lt } from 'semver';
import { getReporterOutputs } from '../../utils/reporters';
import { minPlaywrightVersionForBlobReports } from '../../utils/versions';
import type { Schema } from './schema';

export async function mergeReportsExecutor(
  options: Schema,
  context: ExecutorContext
) {
  const installed = getInstalledPackageVersion('@playwright/test');
  if (installed && lt(installed, minPlaywrightVersionForBlobReports)) {
    throw new Error(
      `The "@nx/playwright:merge-reports" executor requires "@playwright/test" version ${minPlaywrightVersionForBlobReports} or greater (the version that introduced the "blob" reporter and the "merge-reports" CLI). You are currently using version ${installed}.`
    );
  }

  const { config, expectedSuites } = options;
  const { projectName } = context;
  if (!projectName) {
    throw new Error(
      'The "@nx/playwright:merge-reports" executor must be run for a project.'
    );
  }

  const projectRoot = join(
    context.root,
    context.projectsConfigurations.projects[projectName].root
  );
  const configPath = join(projectRoot, config);
  const playwrightConfig =
    await loadConfigFile<PlaywrightTestConfig>(configPath);
  const reporterOutputs = getReporterOutputs(playwrightConfig);
  const blobReporterOutput = reporterOutputs.find(
    (r): r is [reporter: string, output: string] =>
      r[0] === 'blob' && r[1] !== undefined
  );

  if (!blobReporterOutput) {
    output.warn({
      title: 'The blob reporter is not configured',
      bodyLines: [
        'The "blob" reporter is not configured in the Playwright configuration. Skipping merging the reports.',
        '',
        'To merge reports across tasks, enable the "blob" reporter in your Playwright configuration.',
        'If using the preset from "@nx/playwright/preset", you can do this by setting `generateBlobReports: true` in the preset options.',
        '',
        'For more information see:',
        '- Blob reporter: https://playwright.dev/docs/test-reporters#blob-reporter',
        '- Merging reports: https://playwright.dev/docs/test-cli#merge-reports',
      ],
    });

    return { success: true };
  }

  if (reporterOutputs.length === 1) {
    output.warn({
      title: 'No additional reporters are configured',
      bodyLines: [
        'Only the "blob" reporter is configured in your Playwright configuration.',
        'To produce a different merged report, add at least one additional reporter alongside the "blob" reporter.',
      ],
    });
  }

  const blobReportDir = blobReporterOutput[1];
  const absoluteBlobReportDir = join(projectRoot, blobReportDir);

  if (!existsSync(absoluteBlobReportDir)) {
    output.warn({
      title: 'Merging the blob reports skipped',
      bodyLines: [
        `The blob reporter output directory "${blobReportDir}" does not exist.`,
        'This can happen if no Playwright tests were run, or due to a misconfiguration.',
        '',
        'For more information see:',
        '- Merge Atomized Outputs: https://nx.dev/docs/technologies/test-tools/playwright/guides/merge-atomized-outputs',
      ],
    });
    return { success: true };
  }

  const blobReportFiles = collectBlobReports(absoluteBlobReportDir);
  const pmc = getPackageManagerCommand();

  const result = spawnSync(
    pmc.exec,
    ['playwright', 'merge-reports', blobReportDir, '--config', configPath],
    {
      cwd: projectRoot,
      stdio: 'inherit',
      shell: true,
      windowsHide: true,
    }
  );

  if (result.error) {
    output.error({
      title: 'Merging the blob reports failed',
      bodyLines: [result.error.message, 'See above for more details.'],
    });

    return { success: false };
  }

  if (result.status !== 0) {
    output.error({
      title: 'Merging the blob reports failed',
      bodyLines: [
        `Process exited with code ${result.status}`,
        'See above for more details.',
      ],
    });

    return { success: false };
  }

  if (expectedSuites !== undefined) {
    if (blobReportFiles.length !== expectedSuites) {
      const hasAdditionalReports = blobReportFiles.length > expectedSuites;

      output.warn({
        title: hasAdditionalReports
          ? 'There are more blob reports than expected'
          : 'Some test results were not reported',
        bodyLines: [
          `Expected results for ${expectedSuites} test suites, but ${blobReportFiles.length} were reported.`,
          ...(hasAdditionalReports
            ? [
                `Ensure the blob reporter's output folder only contains the blob reports for the test suites that were run.`,
              ]
            : []),
        ],
      });
    }
  }

  return { success: true };
}

export default mergeReportsExecutor;

function collectBlobReports(blobReportsDir: string): string[] {
  const blobReportFiles: string[] = [];

  for (const report of readdirSync(blobReportsDir)) {
    if (report.endsWith('.zip')) {
      blobReportFiles.push(join(blobReportsDir, report));
    }
  }

  return blobReportFiles;
}
