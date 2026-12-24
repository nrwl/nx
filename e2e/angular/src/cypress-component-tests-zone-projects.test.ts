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

describe('Angular Cypress Component Tests - Zone.js projects', () => {
  let setup: CypressComponentTestsSetup;

  beforeAll(async () => {
    setup = setupCypressComponentTests(false);
  });

  afterAll(() => cleanupCypressComponentTests());

  it('should successfully run for an app', async () => {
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

  it('should successfully run for a lib', async () => {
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
