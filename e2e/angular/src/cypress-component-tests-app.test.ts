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

describe('Angular Cypress Component Tests - App', () => {
  let setup: CypressComponentTestsSetup;

  beforeAll(async () => {
    setup = setupCypressComponentTests();
  });

  afterAll(() => cleanupCypressComponentTests());

  it('should test app', async () => {
    const { appName } = setup;

    runCLI(
      `generate @nx/angular:cypress-component-configuration --project=${appName} --generate-tests --no-interactive`
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `${appName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${appName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);
});
