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
  keepDaemonHashing: vi.fn(),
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

  it('should have Rust keep the daemon hasher it makes', () => {
    daemon.enabled = true;

    expect(rustHashingOf(createTaskHasher({} as any, {}))).toEqual({
      through: 'daemon',
    });
  });

  it('should stay the kept hasher when another is made directly', () => {
    daemon.enabled = false;
    const hasher = createTaskHasher({} as any, {});

    new InProcessTaskHasher({} as any, {}, {} as any, {});

    expect(rustHashingOf(hasher)).not.toBeNull();
  });
});
