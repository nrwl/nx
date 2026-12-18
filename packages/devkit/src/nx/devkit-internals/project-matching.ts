import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/project-matching')
>('nx/src/devkit-internals/project-matching', 'nx/src/devkit-internals');
