import { keepDaemonHashingOverGraph } from '../native/transform-objects';
import { createTaskHasher } from './create-task-hasher';
import { InProcessTaskHasher, rustHashingOf } from './task-hasher';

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
  keepInProcessHashing: vi.fn(),
}));
vi.mock('../native/transform-objects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native/transform-objects')>()),
  keepDaemonHashingOverGraph: vi.fn(),
}));
vi.mock('./native-task-hasher-impl', () => ({
  NativeTaskHasherImpl: class {},
}));

describe('createTaskHasher', () => {
  it('should have Rust keep the in-process hasher it makes', () => {
    daemon.enabled = false;

    expect(rustHashingOf(createTaskHasher({} as any, {}))).toEqual({
      through: 'process',
      plansFromUltracache: false,
    });
  });

  it('should have Rust keep the daemon hasher it makes, with a planner over its graph', () => {
    daemon.enabled = true;
    const projectGraph = { version: 'the run graph' } as any;
    const nxJson = { namedInputs: { default: [] } };

    expect(rustHashingOf(createTaskHasher(projectGraph, nxJson))).toEqual({
      through: 'daemon',
    });
    expect(keepDaemonHashingOverGraph).toHaveBeenLastCalledWith(
      expect.anything(),
      nxJson,
      projectGraph
    );
  });

  it('should stay the kept hasher when another is made directly', () => {
    daemon.enabled = false;
    const hasher = createTaskHasher({} as any, {});

    new InProcessTaskHasher({} as any, {}, {} as any, {});

    expect(rustHashingOf(hasher)).not.toBeNull();
  });
});
