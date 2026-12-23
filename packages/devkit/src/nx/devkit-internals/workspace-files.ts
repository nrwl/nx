import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/workspace-files')
>('nx/src/devkit-internals/workspace-files', 'nx/src/devkit-internals');
