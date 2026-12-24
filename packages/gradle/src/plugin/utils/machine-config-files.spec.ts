import { join } from 'node:path';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { getMachineConfigFiles } from './machine-config-files';

describe('getMachineConfigFiles', () => {
  let home: TempFs;

  beforeEach(() => {
    home = new TempFs('gradle-home');
    vi.stubEnv('GRADLE_USER_HOME', home.tempDir);
    vi.stubEnv('JAVA_HOME', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    home.cleanup();
  });

  it('should name files that do not exist yet', () => {
    const { paths, directories } = getMachineConfigFiles([
      join('/ws', 'gradlew'),
      join('/ws', 'nested', 'gradlew'),
    ]);

    expect(paths).toEqual([
      join(home.tempDir, 'gradle.properties'),
      join(home.tempDir, 'init.gradle'),
      join(home.tempDir, 'init.gradle.kts'),
      join('/ws', 'local.properties'),
      join('/ws', 'nested', 'local.properties'),
    ]);
    expect(directories).toEqual([join(home.tempDir, 'init.d')]);
  });

  it('should include init scripts and the JDK release', async () => {
    vi.stubEnv('JAVA_HOME', '/jdk');
    await home.createFiles({
      'init.d/b.gradle': '',
      'init.d/a.gradle.kts': '',
      'init.d/readme.txt': '',
    });

    const { paths } = getMachineConfigFiles([]);

    expect(paths.slice(3)).toEqual([
      join(home.tempDir, 'init.d', 'a.gradle.kts'),
      join(home.tempDir, 'init.d', 'b.gradle'),
      join('/jdk', 'release'),
    ]);
  });
});
