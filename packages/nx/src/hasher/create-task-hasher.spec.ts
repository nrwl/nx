import { buildGlobalTaskHasherOverGraph } from '../native/transform-objects';
import { createTaskHasher } from './create-task-hasher';
import {
  DaemonBasedTaskHasher,
  InProcessTaskHasher,
  globalTaskHasherKind,
} from './task-hasher';

const daemon = vi.hoisted(() => ({
  enabled: false,
  native: true,
  asked: vi.fn(),
}));
const binding = vi.hoisted(() => ({ experiment: true, isWasm: false }));
vi.mock('../daemon/client', () => ({
  daemonClient: {
    enabled: () => {
      daemon.asked();
      return daemon.enabled;
    },
    get nativeBinding() {
      return daemon.native ? () => ({}) : undefined;
    },
  },
}));
vi.mock('../project-graph/build-project-graph', () => ({
  getFileMap: () => ({ rustReferences: {} }),
}));
vi.mock('../native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native')>();
  return {
    ...actual,
    nativeExperimentEnabled: () => binding.experiment,
    get IS_WASM() {
      return binding.isWasm;
    },
  };
});
vi.mock('../native/transform-objects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native/transform-objects')>()),
  buildGlobalTaskHasherOverGraph: vi.fn(),
}));
vi.mock('./native-task-hasher-impl', () => ({
  NativeTaskHasherImpl: class {},
  BuiltNativeTaskHasherImpl: class {},
  readRootTsConfig: () => {},
}));

describe('createTaskHasher', () => {
  const build = vi.mocked(buildGlobalTaskHasherOverGraph);
  const projectGraph = { version: 'the run graph' } as any;
  const nxJson = { namedInputs: { default: [] } };

  beforeEach(() => {
    binding.experiment = true;
    binding.isWasm = false;
    daemon.native = true;
    daemon.asked.mockClear();
    build.mockReset();
  });

  it('should hash through the hasher Rust picked, not the one JS would pick', () => {
    daemon.enabled = true;
    build.mockReturnValueOnce({} as any);

    expect(
      globalTaskHasherKind(createTaskHasher(projectGraph, nxJson))
    ).toEqual({ through: 'process', plansFromUltracache: false });

    daemon.enabled = false;
    build.mockReturnValueOnce(null);

    expect(
      globalTaskHasherKind(createTaskHasher(projectGraph, nxJson))
    ).toEqual({ through: 'daemon' });
  });

  it('should have the daemon decision made before Rust picks from it', () => {
    createTaskHasher(projectGraph, nxJson);

    expect(daemon.asked.mock.invocationCallOrder[0]).toBeLessThan(
      build.mock.invocationCallOrder[0]
    );
  });

  it.each([
    'without the experiment',
    'on WASM',
    "with a daemon client that is not Rust's",
  ])('should make the hasher itself %s, and no global one', (where) => {
    binding.experiment = where !== 'without the experiment';
    binding.isWasm = where === 'on WASM';
    daemon.native = where !== "with a daemon client that is not Rust's";

    daemon.enabled = false;
    const inProcess = createTaskHasher(projectGraph, nxJson);
    daemon.enabled = true;
    const throughDaemon = createTaskHasher(projectGraph, nxJson);

    expect(inProcess).toBeInstanceOf(InProcessTaskHasher);
    expect(throughDaemon).toBeInstanceOf(DaemonBasedTaskHasher);
    expect(globalTaskHasherKind(inProcess)).toBeNull();
    expect(globalTaskHasherKind(throughDaemon)).toBeNull();
    expect(build).not.toHaveBeenCalled();
  });

  it('should stay the global task hasher when another is made directly', () => {
    build.mockReturnValueOnce({} as any);
    const hasher = createTaskHasher(projectGraph, nxJson);

    new InProcessTaskHasher({} as any, {}, {} as any, {});

    expect(globalTaskHasherKind(hasher)).not.toBeNull();
  });
});
