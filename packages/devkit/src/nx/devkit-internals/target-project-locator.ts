import { requireNxSubject } from '../require-nx-subject';

export = requireNxSubject<
  typeof import('nx/src/devkit-internals/target-project-locator')
>('nx/src/devkit-internals/target-project-locator', 'nx/src/devkit-internals');
