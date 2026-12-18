import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/lock-file-name')
>('nx/src/devkit-internals/lock-file-name', 'nx/src/devkit-internals');
