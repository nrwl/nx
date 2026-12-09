import type { LinterType } from '@nx/js';

export interface Schema {
  directory: string;
  name?: string;
  prefix?: string;
  style?: 'css' | 'scss';
  compiler?: 'swc' | 'babel';
  skipFormat?: boolean;
  skipPackageJson?: boolean;
  tags?: string;
  unitTestRunner?: 'vitest' | 'jest' | 'none';
  inSourceTests?: boolean;
  e2eTestRunner?: 'playwright' | 'cypress' | 'none';
  linter?: LinterType;
  formatter?: 'none' | 'prettier' | 'oxfmt';
  enableTypedLinting?: boolean;
  strict?: boolean;
  useProjectJson?: boolean;
  port?: number;
}

export interface NormalizedSchema extends Schema {
  projectName: string;
  appProjectRoot: string;
  importPath: string;
  prefix: string;
  style: 'css' | 'scss';
  unitTestRunner: 'vitest' | 'jest' | 'none';
  e2eTestRunner: 'playwright' | 'cypress' | 'none';
}
