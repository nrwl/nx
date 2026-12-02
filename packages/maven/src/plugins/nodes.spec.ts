import type { Mock } from 'vitest';
import { createNodes } from './nodes';
import { runMavenAnalysis } from './maven-analyzer';
import { readMavenCache, writeMavenCache } from './maven-data-cache';
import { calculateHashesForCreateNodes } from '@nx/devkit/internal';
import type { CreateNodesContext } from '@nx/devkit';

vi.mock('./maven-analyzer');
vi.mock('./maven-data-cache', async () => ({
  ...(await vi.importActual<any>('./maven-data-cache')),
  readMavenCache: vi.fn(),
  writeMavenCache: vi.fn(),
}));
vi.mock('@nx/devkit/internal', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internal')),
  calculateHashesForCreateNodes: vi.fn(),
}));

describe('createNodes', () => {
  const [, createNodesFn] = createNodes;

  const workspaceRoot = '/workspace';
  const context = { workspaceRoot } as CreateNodesContext;

  beforeEach(() => {
    vi.clearAllMocks();
    (calculateHashesForCreateNodes as Mock).mockResolvedValue(['hash']);
    (readMavenCache as Mock).mockReturnValue({
      get: () => null,
      set: vi.fn(),
    });
    (writeMavenCache as Mock).mockImplementation(() => {});
  });

  // A backslash is a separator on Windows and a filename character on POSIX,
  // so this pins the conversion on both hosts.
  it('should emit config file paths with forward slashes', async () => {
    (runMavenAnalysis as Mock).mockResolvedValue({
      createNodesResults: [
        [
          `${workspaceRoot}/backend\\common/pom.xml`,
          { projects: { 'backend/common': { root: 'backend/common' } } },
        ],
      ],
      createDependenciesResults: [],
    });

    const results = await createNodesFn(['pom.xml'], {}, context);

    expect(results[0][0]).toBe('backend/common/pom.xml');
  });

  it('should return an empty result when the workspace has no root pom.xml', async () => {
    const results = await createNodesFn(
      ['backend/common/pom.xml'],
      {},
      context
    );

    expect(results).toEqual([]);
    expect(runMavenAnalysis).not.toHaveBeenCalled();
  });
});
