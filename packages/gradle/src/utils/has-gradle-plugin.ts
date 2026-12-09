import { readNxJson, Tree } from '@nx/devkit/generators';

export function hasGradlePlugin(tree: Tree): boolean {
  const nxJson = readNxJson(tree);
  return !!nxJson?.plugins?.some((p) =>
    typeof p === 'string' ? p === '@nx/gradle' : p.plugin === '@nx/gradle'
  );
}
