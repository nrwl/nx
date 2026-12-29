import {
  cleanupProject,
  getPackageManagerCommand,
  newProject,
  readJson,
  runCLI,
  runCommand,
  uniq,
} from '@nx/e2e-utils';

describe('Storybook interaction tests', () => {
  const viteApp = uniq('react-vite-app');

  beforeAll(() => {
    newProject({ packages: ['@nx/react', '@nx/storybook'] });
    runCLI(
      `generate @nx/react:app ${viteApp} --bundler=vite --unitTestRunner=none --no-interactive`,
      { timeout: 900_000 }
    );
    runCLI(
      `generate @nx/react:storybook-configuration ${viteApp} --generateStories --no-interactive`,
      { timeout: 900_000 }
    );
    // The generator adds the addon to package.json; inference needs it resolvable.
    runCommand(getPackageManagerCommand().install, { failOnError: true });
  }, 1_200_000);

  afterAll(() => {
    cleanupProject();
  });

  it('should set up the Vitest addon and infer a target that runs it', () => {
    const { devDependencies } = readJson('package.json');
    expect(devDependencies['@storybook/addon-vitest']).toBeDefined();
    // Storybook 11 removed the test runner.
    expect(devDependencies['@storybook/test-runner']).toBeUndefined();

    const project = JSON.parse(runCLI(`show project ${viteApp} --json`));
    // Inferred `command` targets are normalized into `options.command`.
    expect(project.targets['test-storybook'].options.command).toBe(
      'vitest run --config vitest.storybook.config.mts --passWithNoTests'
    );
  });
});
