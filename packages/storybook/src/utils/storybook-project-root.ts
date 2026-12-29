import { dirname } from 'path';

export const storybookConfigGlob = '**/.storybook/main.{js,ts,mjs,mts,cjs,cts}';

export function getProjectRootFromConfigPath(configFilePath: string): string {
  let projectRoot = '';
  if (configFilePath.includes('/.storybook')) {
    projectRoot = dirname(configFilePath).replace('/.storybook', '');
  } else {
    projectRoot = dirname(configFilePath).replace('.storybook', '');
  }
  if (projectRoot === '') {
    projectRoot = '.';
  }
  return projectRoot;
}

// Same derivation as Nx's `toProjectName`. The workspace root has no directory
// segment to name it after, so leave it undefined and let the caller complain.
export function nameFromRoot(projectRoot: string): string | undefined {
  const segment = projectRoot.split(/[\/\\]/g).pop();
  return !segment || segment === '.' ? undefined : segment.toLowerCase();
}
