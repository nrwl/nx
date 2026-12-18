import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/create-nodes')
>('nx/src/devkit-internals/create-nodes', 'nx/src/devkit-internals');
