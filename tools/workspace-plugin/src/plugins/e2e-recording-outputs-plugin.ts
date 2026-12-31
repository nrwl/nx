import type { CreateNodes } from '@nx/devkit';
import { posix } from 'node:path';

/**
 * Lists each atomized e2e spec's recordings (see
 * e2e/utils/recording-environment.ts) as its outputs. Per spec, because specs
 * of a project share a folder and outputs have no token for the spec. Nx Agents
 * upload failed tasks' outputs too, so a failing spec's recordings reach Nx Cloud.
 */
export const createNodes: CreateNodes = [
  'e2e/*/**/*.{spec,test}.{ts,tsx,js,jsx}',
  (specFiles) =>
    specFiles.map((specFile) => {
      const projectRoot = specFile.split('/').slice(0, 2).join('/');
      const spec = posix.relative(projectRoot, specFile);
      return [
        specFile,
        {
          projects: {
            [projectRoot]: {
              targets: {
                [`e2e-ci--${spec}`]: {
                  outputs: [`{projectRoot}/dist/recordings/${spec}`],
                },
              },
            },
          },
        },
      ] as const;
    }),
];
