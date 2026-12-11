import { logger } from '@nx/devkit';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { join } from 'path';
import { warnOnDeprecatedNgPackagrExecutor } from './deprecation';

describe('warnOnDeprecatedNgPackagrExecutor', () => {
  const originalPlatform = process.platform;
  let tempFs: TempFs;

  beforeEach(() => {
    // Keeps the process's workspace root elsewhere, so reading it instead of
    // the given root fails the cases that warn.
    tempFs = new TempFs('ng-packagr-deprecation', false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setPlatform(originalPlatform);
    tempFs.cleanup();
  });

  it.each`
    core         | build        | installed
    ${'~22.3.0'} | ${'~22.3.0'} | ${'22.3.0'}
    ${'^22.0.0'} | ${'~22.3.0'} | ${'22.3.1'}
  `(
    'should warn when @angular/core is $core ($installed installed) and @angular/build is $build',
    ({ core, build, installed }) => {
      const warn = run({ core, build, installed });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'The "@nx/angular:package" executor is deprecated. Use the "@nx/angular:library" executor instead. ' +
          "Run `nx g @nx/angular:convert-to-library-executor --project=ui` to convert the library, or to see why it can't be converted."
      );
    }
  );

  it.each`
    core         | build        | installed
    ${'~22.3.0'} | ${'~22.2.0'} | ${'22.3.0'}
    ${'~22.3.0'} | ${'~22.3.0'} | ${'22.2.9'}
  `(
    'should not warn when @angular/core is $core ($installed installed) and @angular/build is $build',
    ({ core, build, installed }) => {
      expect(run({ core, build, installed })).not.toHaveBeenCalled();
    }
  );

  it.each`
    location             | calls
    ${'node_modules'}    | ${1}
    ${'../node_modules'} | ${0}
  `(
    'should count an installed @angular/build 22.3.1 within a declared ^22.0.0 only from the workspace node_modules ($location)',
    ({ location, calls }) => {
      const warn = run({
        core: '~22.3.0',
        build: '^22.0.0',
        installed: '22.3.0',
        installedBuild: { version: '22.3.1', location },
      });

      expect(warn).toHaveBeenCalledTimes(calls);
    }
  );

  it('should quote a project name the shell would split', () => {
    setPlatform('linux');

    const warn = run({
      core: '~22.3.0',
      build: '~22.3.0',
      installed: '22.3.0',
      projectName: 'shared ui',
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Run `nx g @nx/angular:convert-to-library-executor '--project=shared ui'`"
      )
    );
  });

  it.each(['ui%HOME%', 'ui!TEAM!'])(
    'should name the generator instead of printing a command the Windows shell would expand in %s',
    (projectName) => {
      setPlatform('win32');

      const warn = run({
        core: '~22.3.0',
        build: '~22.3.0',
        installed: '22.3.0',
        projectName,
      });

      expect(warn).toHaveBeenCalledWith(
        'The "@nx/angular:package" executor is deprecated. Use the "@nx/angular:library" executor instead. ' +
          'Run the "@nx/angular:convert-to-library-executor" generator to convert the library, or to see why it can\'t be converted.'
      );
    }
  );

  function run({
    core,
    build,
    installed,
    installedBuild,
    projectName = 'ui',
  }: {
    core: string;
    build: string;
    installed: string;
    installedBuild?: { version: string; location: string };
    projectName?: string;
  }) {
    tempFs.createFileSync(
      'workspace/package.json',
      JSON.stringify({
        dependencies: { '@angular/core': core },
        devDependencies: { '@angular/build': build },
      })
    );
    tempFs.createFileSync(
      'workspace/node_modules/@angular/core/package.json',
      JSON.stringify({ name: '@angular/core', version: installed })
    );
    if (installedBuild) {
      tempFs.createFileSync(
        join(
          'workspace',
          installedBuild.location,
          '@angular/build/package.json'
        ),
        JSON.stringify({
          name: '@angular/build',
          version: installedBuild.version,
        })
      );
    }
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    warnOnDeprecatedNgPackagrExecutor(
      '@nx/angular:package',
      projectName,
      join(tempFs.tempDir, 'workspace')
    );
    return warn;
  }

  function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});
