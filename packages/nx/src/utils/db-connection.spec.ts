import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDbConnection, connectToNxDb } from '../native-bindings';

describe('where databases live', () => {
  let dir: string;
  let machineDb: string;
  let removeDbConnections: () => void;

  const databases = () =>
    readdirSync(join(dir, 'data')).filter((name) => name.endsWith('.db'));

  beforeAll(() => {
    const probe = mkdtempSync(join(tmpdir(), 'nx-machine-db-'));
    closeDbConnection(connectToNxDb(probe));
    [machineDb] = readdirSync(probe).filter((name) => name.endsWith('.db'));
    rmSync(probe, { recursive: true, force: true });
  });

  beforeEach(async () => {
    vi.resetModules();
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'nx-db-connection-')));
    // Nothing is shared, so every database is in the workspace data directory.
    vi.stubEnv('NX_WORKSPACE_DATA_DIRECTORY', join(dir, 'data'));
    ({ removeDbConnections } = await import('./db-connection'));
  });

  afterEach(() => {
    removeDbConnections();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  describe.each(['true', 'false'])('with CI=%s', (ci) => {
    beforeEach(() => vi.stubEnv('CI', ci));

    it('should name the task cache database by machine, even in the workspace', async () => {
      const { getDbConnection } = await import('./db-connection');
      getDbConnection();

      expect(databases()).toEqual([machineDb]);
    });

    it("should not name the checkout's own database by machine", async () => {
      const { getLocalDbConnection } = await import('./db-connection');
      getLocalDbConnection();

      const [name, ...others] = databases();
      expect(others).toEqual([]);
      expect(name).toMatch(/^workspace-v\d+\.db$/);
    });
  });

  it.each([
    ['true', /^workspace-v\d+\.db$/],
    ['false', /^plugin-cache-v\d+\.db$/],
  ])(
    'should keep plugin results with CI=%s in %s',
    async (ci, expectedName) => {
      vi.stubEnv('CI', ci);
      const { withPluginCache } =
        await import('../project-graph/plugins/isolation/plugin-cache-db');

      expect(withPluginCache((cache) => cache.result('none'), 'failed')).toBe(
        null
      );
      const [name, ...others] = databases();
      expect(others).toEqual([]);
      expect(name).toMatch(expectedName);
    }
  );
});
