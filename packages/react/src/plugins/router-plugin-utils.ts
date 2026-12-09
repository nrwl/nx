import { resolveInstalledPackage } from '@nx/devkit/internals/workspace';

export function resolveOptionalModule(
  request: string,
  directory: string
): string | null {
  try {
    return resolveInstalledPackage(request, [directory], directory);
  } catch {
    return null;
  }
}
