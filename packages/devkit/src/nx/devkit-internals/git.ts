import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/git')>(
  'nx/src/devkit-internals/git',
  'nx/src/devkit-internals'
);
