import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/generators')>(
  'nx/src/devkit-exports/generators',
  'nx/src/devkit-exports'
);
