import {
  configureCypressComponentTesting,
  runCLI,
  cypressTaskEnv,
  shouldRunCypressTests,
} from '@nx/e2e-utils';
import {
  setupCypressComponentTests,
  cleanupCypressComponentTests,
  CypressComponentTestsSetup,
} from './cypress-component-tests-setup';

describe('Angular Cypress Component Tests - Lib', () => {
  let setup: CypressComponentTestsSetup;

  beforeAll(async () => {
    setup = setupCypressComponentTests();
  });

  afterAll(() => cleanupCypressComponentTests());

  it('should successfully component test lib being used in app', async () => {
    const { usedInAppLibName } = setup;

    runCLI(
      `generate @nx/angular:cypress-component-configuration --project=${usedInAppLibName} --generate-tests --no-interactive`
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `${usedInAppLibName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${usedInAppLibName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);
});
