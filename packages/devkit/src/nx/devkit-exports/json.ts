import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-exports/json')>(
  'nx/src/devkit-exports/json',
  'nx/src/devkit-exports'
);
