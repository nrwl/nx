import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/globs')>(
  'nx/src/devkit-internals/globs',
  'nx/src/devkit-internals'
);
