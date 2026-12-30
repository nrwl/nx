import { setGlobalDaemonTaskHasherOverGraph } from '../native/transform-objects';
import { createTaskHasher } from './create-task-hasher';
import { InProcessTaskHasher, globalTaskHasherKind } from './task-hasher';

const daemon = vi.hoisted(() => ({ enabled: false }));
vi.mock('../daemon/client', () => ({
  daemonClient: { enabled: () => daemon.enabled, nativeBinding: () => ({}) },
}));
vi.mock('../project-graph/build-project-graph', () => ({
  getFileMap: () => ({ rustReferences: {} }),
}));
vi.mock('../native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native')>()),
  nativeExperimentEnabled: () => true,
  setGlobalInProcessTaskHasher: vi.fn(),
}));
vi.mock('../native/transform-objects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native/transform-objects')>()),
  setGlobalDaemonTaskHasherOverGraph: vi.fn(),
}));
vi.mock('./native-task-hasher-impl', () => ({
  NativeTaskHasherImpl: class {},
}));

describe('createTaskHasher', () => {
  it('should make the in-process hasher it makes the global task hasher', () => {
    daemon.enabled = false;

    expect(globalTaskHasherKind(createTaskHasher({} as any, {}))).toEqual({
      through: 'process',
      plansFromUltracache: false,
    });
  });

  it('should make the daemon hasher it makes the global task hasher, over its graph and nx.json', () => {
    daemon.enabled = true;
    const projectGraph = { version: 'the run graph' } as any;
    const nxJson = { namedInputs: { default: [] } };

    expect(
      globalTaskHasherKind(createTaskHasher(projectGraph, nxJson))
    ).toEqual({
      through: 'daemon',
    });
    expect(setGlobalDaemonTaskHasherOverGraph).toHaveBeenLastCalledWith(
      expect.anything(),
      nxJson,
      projectGraph
    );
  });

  it('should stay the global task hasher when another is made directly', () => {
    daemon.enabled = false;
    const hasher = createTaskHasher({} as any, {});

    new InProcessTaskHasher({} as any, {}, {} as any, {});

    expect(globalTaskHasherKind(hasher)).not.toBeNull();
  });
});
