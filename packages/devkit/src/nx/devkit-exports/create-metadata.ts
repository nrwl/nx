import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-exports/create-metadata')
>('nx/src/devkit-exports/create-metadata', 'nx/src/devkit-exports');
