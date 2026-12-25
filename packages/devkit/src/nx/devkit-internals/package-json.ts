import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/package-json')
>('nx/src/devkit-internals/package-json', 'nx/src/devkit-internals');
