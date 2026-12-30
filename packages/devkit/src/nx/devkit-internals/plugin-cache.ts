import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/plugin-cache')
>('nx/src/devkit-internals/plugin-cache', 'nx/src/devkit-internals');
