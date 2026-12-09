import type { LinterType } from '@nx/js';

export interface Schema {
  directory: string;
  name?: string;
  importPath?: string;
  tags?: string;
  unitTestRunner?: 'vitest' | 'jest' | 'none';
  linter?: LinterType;
  formatter?: 'none' | 'prettier' | 'oxfmt';
  publishable?: boolean;
  buildable?: boolean;
  strict?: boolean;
  js?: boolean;
  skipFormat?: boolean;
  skipPackageJson?: boolean;
  enableTypedLinting?: boolean;
  useProjectJson?: boolean;
}

export interface NormalizedSchema extends Schema {
  projectName: string;
  projectRoot: string;
  importPath: string;
  fileName: string;
  tagName: string;
  className: string;
  unitTestRunner: 'vitest' | 'jest' | 'none';
}
