import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/split-target')
>('nx/src/devkit-internals/split-target', 'nx/src/devkit-internals');
