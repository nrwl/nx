import { assertGeneratorsEnforceVersionFloor } from '@nx/devkit/internal-testing-utils';
import { join } from 'node:path';

describe('@nx/storybook generators enforce supported version floor', () => {
  assertGeneratorsEnforceVersionFloor({
    packageRoot: join(__dirname, '..', '..'),
    packageName: 'storybook',
    subFloorVersion: '~8.6.0',
    // `migrate-9` lifts sub-floor workspaces (v8) onto the v9 floor;
    // gating it on the current floor would block its only use case.
    excludeGenerators: ['migrate-9'],
  });
});
