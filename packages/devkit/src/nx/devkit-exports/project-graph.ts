import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/project-graph')>(
  'nx/src/devkit-exports/project-graph',
  'nx/src/devkit-exports'
);
