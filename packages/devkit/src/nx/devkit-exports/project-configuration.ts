import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-exports/project-configuration')
>('nx/src/devkit-exports/project-configuration', 'nx/src/devkit-exports');
