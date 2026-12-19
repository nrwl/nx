import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-exports/create-dependencies')
>('nx/src/devkit-exports/create-dependencies', 'nx/src/devkit-exports');
