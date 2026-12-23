import type { Mock } from 'vitest';
import { readNxJson } from '../config/nx-json';
import type { WorkspaceContext } from '../native-bindings';
import { getWorkspaceContext } from '../utils/workspace-context';
import { watchProjectGraphWithEngine } from './native-project-graph-engine';

vi.mock('../utils/workspace-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/workspace-context')>()),
  getWorkspaceContext: vi.fn(),
}));
vi.mock('../config/nx-json', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/nx-json')>()),
  readNxJson: vi.fn(),
}));

describe('graph engine inputs', () => {
  it('rejects, rather than throws, when nx.json cannot be read', async () => {
    const configureProjectGraph =
      vi.fn<WorkspaceContext['configureProjectGraph']>();
    (getWorkspaceContext as Mock).mockReturnValue({
      configureProjectGraph,
      watchProjectGraph: vi.fn(),
    });
    await watchProjectGraphWithEngine('file-map.json', () => {});
    (readNxJson as Mock).mockImplementation(() => {
      throw new Error('ValueExpected in nx.json');
    });

    const [readInputs] = configureProjectGraph.mock.calls[0];

    await expect(readInputs()).rejects.toThrow('ValueExpected in nx.json');
  });
});
