import type { Mock } from 'vitest';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { PluginCache, resetWorkspaceContext } from '@nx/devkit/internal';
import { runMavenAnalysis } from './maven-analyzer';
import { createNodes } from './nodes';

const versions = vi.hoisted(() => ({ nxVersion: '1.0.0' }));

vi.mock('./maven-analyzer', () => ({ runMavenAnalysis: vi.fn() }));
vi.mock('../utils/versions', () => versions);

describe('@nx/maven createNodes', () => {
  let tempFs: TempFs;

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
    vi.restoreAllMocks();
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

  it('should not cache the workspace path', async () => {
    (runMavenAnalysis as Mock).mockResolvedValue({
      createNodesResults: [],
      createDependenciesResults: [],
      workspaceRoot: tempFs.tempDir,
    });
    const set = vi.spyOn(PluginCache.prototype, 'set');
    await run();

    expect(set).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(set.mock.calls[0])).not.toContain(tempFs.tempDir);
  });

  it('should reuse an earlier analysis after switching back', async () => {
    const first = await run();
    tempFs.writeFile('pom.xml', '<project></project>');
    await run();
    tempFs.writeFile('pom.xml', '<project/>');

    expect(await run()).toEqual(first);
    expect(runMavenAnalysis).toHaveBeenCalledTimes(2);
  });
});
