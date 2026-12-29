import { getPackageManagerCommand } from '../../../utils/package-manager';
import { execSync } from 'child_process';
import { isNxCloudUsed } from '../../../utils/nx-cloud-utils';
import { output } from '../../../utils/output';
import {
  getNxCloudConnectCommand,
  isNxCloudLoginError,
  withNxCloudApiFromEnv,
} from '../../../nx-cloud/utilities/nx-cloud-login-error';
import { readNxJson } from '../../../config/nx-json';
import {
  connectExistingRepoToNxCloudPrompt,
  connectWorkspaceToCloud,
} from './connect-to-nx-cloud';

export async function viewLogs(): Promise<number | undefined> {
  const cloudUsed = isNxCloudUsed(readNxJson());
  if (cloudUsed) {
    output.error({
      title: 'Your workspace is already connected to Nx Cloud',
      bodyLines: [
        `Refer to the output of the last command to find the Nx Cloud link to view the run details.`,
      ],
    });
    return 1;
  }

  const setupNxCloud = await connectExistingRepoToNxCloudPrompt(
    'view-logs',
    'setupViewLogs'
  );
  if (setupNxCloud !== 'yes') {
    return;
  }

  try {
    output.log({
      title: 'Connecting to Nx Cloud',
    });
    await connectWorkspaceToCloud({
      installationSource: 'view-logs',
      generateToken: true,
    });
  } catch (e) {
    if (isNxCloudLoginError(e)) {
      // Connecting first would leave view-logs refusing a connected workspace.
      const connectLine = `  ${getNxCloudConnectCommand({ generateToken: true })}`;
      const viewLogsLine = `  ${withNxCloudApiFromEnv('npx nx view-logs')}`;
      output.error({
        title: e.title,
        bodyLines: e.bodyLines.map((line) =>
          line === connectLine ? viewLogsLine : line
        ),
      });
      return 1;
    }
    output.log({
      title: 'Failed to connect to Nx Cloud',
    });
    console.log(e);
    return 1;
  }

  const pmc = getPackageManagerCommand();
  // Intentionally not runNxSync: this invokes the separate `nx-cloud` binary,
  // not the nx CLI that runNxSync resolves.
  execSync(`${pmc.exec} nx-cloud upload-and-show-run-details`, {
    stdio: [0, 1, 2],
    windowsHide: true,
  });

  if (!cloudUsed) {
    output.note({
      title: 'Your workspace is now connected to Nx Cloud',
      bodyLines: [`Learn more about Nx Cloud at https://nx.dev/nx-cloud`],
    });
  }
  return 0;
}
