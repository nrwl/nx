import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<typeof import('nx/src/devkit-internals/shebang')>(
  'nx/src/devkit-internals/shebang',
  'nx/src/devkit-internals'
);
