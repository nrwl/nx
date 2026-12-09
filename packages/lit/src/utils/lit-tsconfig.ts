import { joinPathFragments, Tree, updateJson } from '@nx/devkit';

/**
 * Lit's `@customElement`/`@property` decorators (`lit/decorators.js`) are
 * legacy (experimental) decorators: they need `experimentalDecorators` and
 * `useDefineForClassFields: false` so class fields are not defined before
 * the decorators run. Patches `compilerOptions` in place when the file
 * exists; a missing tsconfig is not an error (the workspace root config
 * may already carry these options).
 */
export function updateLitTsConfig(tree: Tree, tsconfigPath: string): void {
  if (!tree.exists(tsconfigPath)) {
    return;
  }
  updateJson(tree, tsconfigPath, (json) => {
    json.compilerOptions = {
      ...(json.compilerOptions ?? {}),
      experimentalDecorators: true,
      useDefineForClassFields: false,
    };
    return json;
  });
}

export function updateLitTsConfigs(
  tree: Tree,
  projectRoot: string,
  tsconfigFileNames: string[]
): void {
  for (const fileName of tsconfigFileNames) {
    updateLitTsConfig(tree, joinPathFragments(projectRoot, fileName));
  }
}
