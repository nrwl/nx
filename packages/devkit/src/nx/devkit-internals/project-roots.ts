import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/project-roots')
>('nx/src/devkit-internals/project-roots', 'nx/src/devkit-internals');
