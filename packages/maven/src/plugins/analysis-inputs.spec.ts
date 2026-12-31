import { renameSync } from 'node:fs';
import type { Mock } from 'vitest';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { runWithReportedInputs } from '@nx/devkit/internal';
import { isAnalysisCurrent, runMavenAnalysis } from './maven-analyzer';

vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  runWithReportedInputs: vi.fn(),
}));

describe('isAnalysisCurrent', () => {
  let tempFs: TempFs;

  beforeEach(async () => {
    tempFs = new TempFs('maven-inputs');
    await tempFs.createFiles({
      'settings.xml': '1',
      'lib/maven-core-3.jar': '',
    });
  });
  afterEach(() => tempFs.cleanup());

  async function analyze(reported = true) {
    (runWithReportedInputs as Mock).mockResolvedValue({
      createNodesResults: [],
      createDependenciesResults: [],
      ...(reported && {
        reportedInputs: {
          paths: ['settings.xml', 'toolchains.xml'].map(
            (name) => `${tempFs.tempDir}/${name}`
          ),
          directories: [`${tempFs.tempDir}/lib`],
        },
      }),
    });
    return runMavenAnalysis(tempFs.tempDir, {});
  }

  it('should hold while nothing it depended on changes', async () => {
    const analysis = await analyze();
    tempFs.writeFile('unrelated.txt', '1');
    expect(isAnalysisCurrent(analysis)).toBe(true);
  });

  it.each(['settings.xml', 'toolchains.xml', 'lib/maven-core-4.jar'])(
    'should not hold once %s changes or appears',
    async (file) => {
      const analysis = await analyze();
      tempFs.writeFile(file, '2');
      expect(isAnalysisCurrent(analysis)).toBe(false);
    }
  );

  it('should not hold once a file moves to another path it checked', async () => {
    const analysis = await analyze();
    renameSync(
      `${tempFs.tempDir}/settings.xml`,
      `${tempFs.tempDir}/toolchains.xml`
    );
    expect(isAnalysisCurrent(analysis)).toBe(false);
  });

  it('should hold for a Maven plugin too old to report', async () => {
    expect(isAnalysisCurrent(await analyze(false))).toBe(true);
  });
});
