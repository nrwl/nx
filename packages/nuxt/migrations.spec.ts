import json = require('./migrations.json');

import { assertValidMigrationPaths } from '@nx/devkit/internal-testing-utils';
import { MigrationsJson } from '@nx/devkit/generators';

describe('nuxt migrations', () => {
  assertValidMigrationPaths(json as MigrationsJson, __dirname);
});
