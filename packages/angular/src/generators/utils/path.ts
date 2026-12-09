import { joinPathFragments } from '@nx/devkit/utils';
import { basename, dirname, relative } from 'path';

export function isOutsideDirectory(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith('../');
}

export function getRelativeImportToFile(
  sourceFilePath: string,
  targetFilePath: string
): string {
  const relativeDirToTarget = relative(
    dirname(sourceFilePath),
    dirname(targetFilePath)
  );

  return `./${joinPathFragments(
    relativeDirToTarget,
    basename(targetFilePath, '.ts')
  )}`;
}
