import type { Mock } from 'vitest';
import { readJsonFile, writeJsonFile } from '@nx/devkit';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { hashObject, resetWorkspaceContext } from '@nx/devkit/internal';
import { getCachePath } from './maven-data-cache';
import { runMavenAnalysis } from './maven-analyzer';
import { createNodes } from './nodes';

const versions = vi.hoisted(() => ({ nxVersion: '1.0.0' }));

vi.mock('./maven-analyzer', () => ({ runMavenAnalysis: vi.fn() }));
vi.mock('../utils/versions', () => versions);

describe('@nx/maven createNodes', () => {
  let tempFs: TempFs;
  let cachePath: string;

  function run(options = {}) {
    // Without a daemon nothing watches the files, so index them again.
    resetWorkspaceContext();
    return createNodes[1](['pom.xml', 'lib/pom.xml'], options, {
      workspaceRoot: tempFs.tempDir,
      nxJsonConfiguration: {},
    } as any);
  }

  beforeEach(async () => {
    versions.nxVersion = '1.0.0';
    vi.stubEnv('NX_DAEMON', 'false');
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'true');
    vi.stubEnv('NX_VERBOSE_LOGGING', 'false');
    tempFs = new TempFs('maven-nodes');
    cachePath = getCachePath(tempFs.tempDir, hashObject({}));
    await tempFs.createFiles({
      'pom.xml': '<project/>',
      'lib/pom.xml': '<project/>',
      'lib/src/test/java/AppTest.java': 'class AppTest {}',
      'other/index.ts': '1',
    });
    let runs = 0;
    (runMavenAnalysis as Mock).mockReset().mockImplementation(async () => ({
      createNodesResults: [['pom.xml', { projects: { '.': {} } }]],
      createDependenciesResults: [],
      generatedAt: ++runs,
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    tempFs.cleanup();
  });

  it('should reuse the analysis when an unrelated file changes', async () => {
    const first = await run();
    tempFs.writeFile('other/index.ts', '2');
    tempFs.writeFile('other/new.ts', '1');

    expect(await run()).toEqual(first);
    expect(runMavenAnalysis).toHaveBeenCalledTimes(1);
  });

  it.each([
    'lib/pom.xml',
    'parent/parent-pom.xml',
    'lib/src/test/java/AppTest.java',
    '.mvn/maven.config',
    'mvnw',
  ])('should rerun the analysis when %s changes', async (file) => {
    await run();
    await tempFs.createFiles({ [file]: 'changed' });
    await run();

    expect(runMavenAnalysis).toHaveBeenCalledTimes(2);
  });

  it('should rerun the analysis when the options change', async () => {
    await run();
    await run({ targetNamePrefix: 'mvn:' });

    expect(runMavenAnalysis).toHaveBeenCalledTimes(2);
  });

  it('should rerun the analysis when the Nx version changes', async () => {
    await run();
    versions.nxVersion = '2.0.0';
    await run();

    expect(runMavenAnalysis).toHaveBeenCalledTimes(2);
  });

  it('should reuse an earlier analysis after switching back', async () => {
    const first = await run();
    tempFs.writeFile('pom.xml', '<project></project>');
    await run();
    tempFs.writeFile('pom.xml', '<project/>');

    expect(await run()).toEqual(first);
    expect(runMavenAnalysis).toHaveBeenCalledTimes(2);
  });

  it('should trim an oversized cache', async () => {
    const keys = Array.from({ length: 100 }, (_, i) => `old${i}`);
    writeJsonFile(cachePath, {
      entries: Object.fromEntries(keys.map((key) => [key, {}])),
      accessOrder: keys,
    });
    await run();

    const { entries } = readJsonFile(cachePath);
    expect(Object.keys(entries)).toHaveLength(20);
    expect(Object.values(entries)).toContainEqual(
      expect.objectContaining({ generatedAt: 1 })
    );
  });
});
