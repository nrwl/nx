import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-exports/package-manager')
>('nx/src/devkit-exports/package-manager', 'nx/src/devkit-exports');
