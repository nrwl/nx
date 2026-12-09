import {
  checkFilesExist,
  cleanupProject,
  newProject,
  runCLI,
  uniq,
} from '@nx/e2e-utils';

describe('Storybook generators and executors for Lit projects', () => {
  const litStorybookApp = uniq('lit-app');

  beforeAll(async () => {
    newProject({
      packages: ['@nx/lit', '@nx/vite', '@nx/storybook'],
    });
    runCLI(
      `generate @nx/lit:app ${litStorybookApp} --e2eTestRunner=none --no-interactive`
    );
    runCLI(
      `generate @nx/lit:storybook-configuration ${litStorybookApp} --no-interactive`
    );
  });

  afterAll(() => {
    cleanupProject();
  });

  describe('build storybook', () => {
    it('should build a lit based storybook setup', () => {
      runCLI(`run ${litStorybookApp}:build-storybook --verbose`);
      checkFilesExist(`${litStorybookApp}/storybook-static/index.html`);
    }, 300_000);
  });
});
