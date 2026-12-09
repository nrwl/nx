import type { Tree } from '@nx/devkit/generators';
import { generateFiles } from '@nx/devkit/generators';
import { join } from 'path';
import type { NormalizedOptions } from '../schema';

export function createFiles(tree: Tree, options: NormalizedOptions): void {
  generateFiles(
    tree,
    join(__dirname, '..', 'files', 'common'),
    join(options.appProjectRoot, 'src'),
    {
      tmpl: '',
      name: options.appProjectName,
      root: options.appProjectRoot,
    }
  );
  if (options.unitTestRunner !== 'none') {
    generateFiles(
      tree,
      join(__dirname, '..', 'files', 'test'),
      join(options.appProjectRoot, 'src'),
      {
        tmpl: '',
      }
    );
  }
}
