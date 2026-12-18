import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/create-nodes')>(
  'nx/src/devkit-exports/create-nodes',
  'nx/src/devkit-exports'
);
