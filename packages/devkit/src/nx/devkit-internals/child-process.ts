import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/child-process')
>('nx/src/devkit-internals/child-process', 'nx/src/devkit-internals');
