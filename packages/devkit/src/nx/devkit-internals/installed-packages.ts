import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/installed-packages')
>('nx/src/devkit-internals/installed-packages', 'nx/src/devkit-internals');
