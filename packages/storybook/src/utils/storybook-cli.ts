import {
  detectPackageManager,
  getPackageManagerCommand,
  workspaceRoot,
} from '@nx/devkit/workspace';
import { spawnSync } from 'node:child_process';

const allowBuildFlag = '--allow-build=esbuild';

/**
 * The command that runs a published Storybook CLI version. Under pnpm 11 and
 * later, `dlx` waits for approval of esbuild's build script or fails on it,
 * and it ignores the decision recorded in pnpm-workspace.yaml, so the command
 * approves the script up front when pnpm accepts the flag.
 */
export function getStorybookDlxCommand(): string {
  const packageManager = detectPackageManager();
  const { dlx } = getPackageManagerCommand(packageManager);
  return packageManager === 'pnpm' && acceptsAllowBuild(dlx)
    ? `${dlx} ${allowBuildFlag}`
    : dlx;
}

let allowBuildAccepted: boolean | undefined;

// pnpm before 10.14 reads the flag as the package to run and fails to resolve
// it. Asking the pnpm that runs covers a version pin, corepack and shims.
function acceptsAllowBuild(dlx: string): boolean {
  if (allowBuildAccepted === undefined) {
    const probe = spawnSync(`${dlx} ${allowBuildFlag}`, {
      cwd: workspaceRoot,
      encoding: 'utf-8',
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
      windowsHide: true,
    });
    // A probe that did not start or was killed says nothing about the flag.
    allowBuildAccepted =
      !probe.error &&
      probe.status !== null &&
      !`${probe.stdout}${probe.stderr}`.includes(
        'ERR_PNPM_SPEC_NOT_SUPPORTED_BY_ANY_RESOLVER'
      );
  }
  return allowBuildAccepted;
}
