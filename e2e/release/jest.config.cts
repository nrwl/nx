/* eslint-disable */
module.exports = {
  // Cold workspace setup has taken over 160 s on a loaded CI agent.
  testTimeout: 300_000,
  transform: {
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'html'],
  maxWorkers: 1,
  globals: {},
  setupFilesAfterEnv: ['<rootDir>/src/setup.ts'],
  globalSetup: '../utils/global-setup.ts',
  globalTeardown: '../utils/global-teardown.ts',
  displayName: 'e2e-release',
  preset: '../jest.preset.e2e.js',
};
