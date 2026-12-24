import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/project-graph')
>('nx/src/devkit-internals/project-graph', 'nx/src/devkit-internals');
