import { logger } from '@nx/devkit/utils';
import {
  getInstalledPackageVersion,
  quoteShellArg,
} from '@nx/devkit/internals/utils';
import { lt } from 'semver';
import { supportsLibraryBuilder } from '../../../generators/utils/version-utils';

export function warnOnDeprecatedNgPackagrExecutor(
  executor: string,
  projectName: string | undefined,
  workspaceRoot: string
): void {
  const installedAngularVersion = getInstalledPackageVersion('@angular/core', [
    workspaceRoot,
  ]);
  if (
    !installedAngularVersion ||
    lt(installedAngularVersion, '22.3.0') ||
    !supportsLibraryBuilder(workspaceRoot, {})
  ) {
    return;
  }

  const command = projectName ? getConvertCommand(projectName) : null;
  const run = command
    ? `Run \`${command}\``
    : 'Run the "@nx/angular:convert-to-library-executor" generator';
  logger.warn(
    `The "${executor}" executor is deprecated. Use the "@nx/angular:library" executor instead. ` +
      `${run} to convert the library, or to see why it can't be converted.`
  );
}

function getConvertCommand(projectName: string): string | null {
  // Double quotes don't stop cmd.exe from expanding `%` and, with delayed expansion, `!`,
  // or PowerShell from expanding `$` and backticks.
  if (process.platform === 'win32' && /[%!$`]/.test(projectName)) {
    return null;
  }
  try {
    return `nx g @nx/angular:convert-to-library-executor ${quoteShellArg(`--project=${projectName}`)}`;
  } catch {
    return null;
  }
}
