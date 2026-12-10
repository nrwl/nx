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
  useBuildableLibInLib,
  updateBuilableLibTestsToAssertAppStyles,
  CypressComponentTestsSetup,
} from './cypress-component-tests-setup';

describe('Angular Cypress Component Tests - Implicit Dep', () => {
  let setup: CypressComponentTestsSetup;

  beforeAll(async () => {
    setup = setupCypressComponentTests();

    // Setup cypress component testing for the buildable lib
    // This is needed for the tests in this file to work
    const { appName, buildableLibName } = setup;
    updateTestToAssertTailwindIsNotApplied(buildableLibName);
    runCLI(
      `generate @nx/angular:cypress-component-configuration --project=${buildableLibName} --generate-tests --build-target=${appName}:build --no-interactive`
    );
  });

  afterAll(() => cleanupCypressComponentTests());

  it('should test lib with implicit dep on buildTarget', async () => {
    const { projectName, appName, buildableLibName, usedInAppLibName } = setup;

    // creates graph like buildableLib -> lib -> app
    // updates the apps styles and they should apply to the buildableLib
    // even though app is not directly connected to buildableLib
    useBuildableLibInLib(projectName, buildableLibName, usedInAppLibName);

    updateBuilableLibTestsToAssertAppStyles(appName, buildableLibName);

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
  });
});
