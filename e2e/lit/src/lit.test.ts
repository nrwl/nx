import {
  checkFilesExist,
  cleanupProject,
  newProject,
  runCLI,
  uniq,
} from '@nx/e2e-utils';

describe('Lit Plugin', () => {
  beforeAll(() => {
    newProject({
      packages: ['@nx/lit', '@nx/vite', '@nx/vitest'],
    });
  });

  afterAll(() => cleanupProject());

  it('should create and build an application', async () => {
    const app = uniq('app');

    runCLI(
      `generate @nx/lit:app ${app} --unitTestRunner=vitest --e2eTestRunner=none`
    );
    checkFilesExist(`${app}/src/app/app.element.ts`);
    checkFilesExist(`${app}/index.html`);

    let result = runCLI(`test ${app}`);
    expect(result).toContain(`Successfully ran target test for project ${app}`);

    result = runCLI(`build ${app}`);
    expect(result).toContain(
      `Successfully ran target build for project ${app}`
    );
  }, 300_000);

  it('should create and build a library', async () => {
    const lib = uniq('lib');

    runCLI(`generate @nx/lit:lib ${lib} --unitTestRunner=vitest`);
    checkFilesExist(`${lib}/src/lib/${lib}.element.ts`);

    const result = runCLI(`build ${lib}`);
    expect(result).toContain(
      `Successfully ran target build for project ${lib}`
    );
  }, 300_000);

  it('should generate a component in the library', async () => {
    const lib = uniq('lib');

    runCLI(`generate @nx/lit:lib ${lib} --unitTestRunner=vitest`);
    runCLI(
      `generate @nx/lit:component ${lib}/src/lib/my-button/my-button --no-interactive`
    );

    checkFilesExist(`${lib}/src/lib/my-button/my-button.ts`);
    checkFilesExist(`${lib}/src/lib/my-button/my-button.spec.ts`);
  }, 300_000);
});
