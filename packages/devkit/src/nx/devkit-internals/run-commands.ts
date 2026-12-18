import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/run-commands')
>('nx/src/devkit-internals/run-commands', 'nx/src/devkit-internals');
