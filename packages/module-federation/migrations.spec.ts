import json = require('./migrations.json');

import { assertValidMigrationPaths } from '@nx/devkit/internal-testing-utils';
import { MigrationsJson } from '@nx/devkit/generators';

describe('module-federation migrations', () => {
  assertValidMigrationPaths(json as MigrationsJson, __dirname);
});
