import {
  configureCypressComponentTesting,
  runCLI,
  cypressTaskEnv,
  shouldRunCypressTests,
} from '@nx/e2e-utils';
import {
  setupCypressComponentTests,
  cleanupCypressComponentTests,
  updateTestToAssertTailwindIsNotApplied,
  CypressComponentTestsSetup,
} from './cypress-component-tests-setup';

describe('Angular Cypress Component Tests - Buildable Lib', () => {
  let setup: CypressComponentTestsSetup;

  beforeAll(async () => {
    setup = setupCypressComponentTests();
  });

  afterAll(() => cleanupCypressComponentTests());

  it('should test buildable lib not being used in app', async () => {
    const { appName, buildableLibName } = setup;

    expect(() => {
      // should error since no edge in graph between lib and app
      runCLI(
        `generate @nx/angular:cypress-component-configuration --project=${buildableLibName} --generate-tests --no-interactive`
      );
    }).toThrow();

    updateTestToAssertTailwindIsNotApplied(buildableLibName);

    runCLI(
      `generate @nx/angular:cypress-component-configuration --project=${buildableLibName} --generate-tests --build-target=${appName}:build --no-interactive`
    );
    if (await shouldRunCypressTests()) {
      const componentTestArgs = await configureCypressComponentTesting(
        `${buildableLibName}/cypress.config.ts`
      );
      expect(
        runCLI(`component-test ${buildableLibName} ${componentTestArgs}`, {
          env: cypressTaskEnv(),
        })
      ).toContain('All specs passed!');
    }
  }, 300_000);
});
