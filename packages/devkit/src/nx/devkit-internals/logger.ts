import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/logger')>(
  'nx/src/devkit-internals/logger',
  'nx/src/devkit-internals'
);
