import {
  DaemonBasedTaskHasher,
  expandNamedInput,
  expandSingleProjectInputs,
  filterUsingGlobPatterns,
  forwardsTo,
  InProcessTaskHasher,
  setGlobalTaskHasher,
  globalTaskHasherKind,
  splitInputsIntoSelfAndDependencies,
  type TaskHasher,
} from './task-hasher';

const native = vi.hoisted(() => ({
  experiment: true,
  setGlobalInProcessTaskHasher: vi.fn(),
  setGlobalDaemonTaskHasher: vi.fn(),
}));
vi.mock('../native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native')>()),
  nativeExperimentEnabled: () => native.experiment,
  setGlobalInProcessTaskHasher: native.setGlobalInProcessTaskHasher,
}));
vi.mock('../native/transform-objects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native/transform-objects')>()),
  setGlobalDaemonTaskHasherOverGraph: native.setGlobalDaemonTaskHasher,
}));
vi.mock('./native-task-hasher-impl', () => ({
  NativeTaskHasherImpl: class {
    hasher = 'hasher';
  },
}));

describe('TaskHasher', () => {
  describe('globalTaskHasherKind', () => {
    const version = { commit: 'c', fetchedAt: 1 };
    const inProcess = (ultracacheConfigurations?: object) =>
      new InProcessTaskHasher(
        {} as any,
        {},
        {} as any,
        {},
        undefined,
        ultracacheConfigurations as any
      );
    const throughDaemon = (nativeBinding?: () => unknown) =>
      new DaemonBasedTaskHasher(
        { nativeBinding } as any,
        { runner: 'options' },
        version
      );
    const forwarder = (): TaskHasher => ({
      hashTask: vi.fn(),
      hashTasks: vi.fn(),
      hashTasksUpfront: vi.fn(),
    });
    const projectGraph = { version: 'the run graph' } as any;
    const nxJson = { namedInputs: { default: [] } };
    const setGlobal = <T extends InProcessTaskHasher | DaemonBasedTaskHasher>(
      hasher: T
    ) => setGlobalTaskHasher(hasher, projectGraph, nxJson);

    beforeEach(() => {
      native.experiment = true;
      native.setGlobalInProcessTaskHasher.mockClear();
      native.setGlobalDaemonTaskHasher.mockClear();
    });

    it("should hand Rust the in-process hasher's hasher and configurations", () => {
      const configurations = { commit: 'c' };

      expect(globalTaskHasherKind(setGlobal(inProcess()))).toEqual({
        through: 'process',
        plansFromUltracache: false,
      });
      expect(
        globalTaskHasherKind(setGlobal(inProcess(configurations)))
      ).toEqual({
        through: 'process',
        plansFromUltracache: true,
      });
      expect(native.setGlobalInProcessTaskHasher.mock.calls).toEqual([
        ['hasher', undefined],
        ['hasher', configurations],
      ]);
    });

    it("should hand Rust what the daemon hasher's requests send, and a planner over the run's graph", () => {
      expect(
        globalTaskHasherKind(setGlobal(throughDaemon(() => ({}))))
      ).toEqual({
        through: 'daemon',
      });
      expect(native.setGlobalDaemonTaskHasher.mock.calls).toEqual([
        [
          {
            runnerOptions: { runner: 'options' },
            ultracacheConfigurationsVersion: version,
          },
          nxJson,
          projectGraph,
        ],
      ]);
    });

    it('should see through a wrapper that only forwards', () => {
      expect(
        globalTaskHasherKind(forwardsTo(forwarder(), setGlobal(inProcess())))
      ).toEqual({ through: 'process', plansFromUltracache: false });
      expect(
        globalTaskHasherKind(
          forwardsTo(forwarder(), setGlobal(throughDaemon(() => ({}))))
        )
      ).toEqual({ through: 'daemon' });
    });

    it('should leave a hasher to JS once a later one is the global task hasher', () => {
      const earlier = setGlobal(inProcess());
      const later = setGlobal(throughDaemon(() => ({})));

      expect(globalTaskHasherKind(earlier)).toBeNull();
      expect(globalTaskHasherKind(forwardsTo(forwarder(), earlier))).toBeNull();
      expect(globalTaskHasherKind(later)).toEqual({ through: 'daemon' });
    });

    it('should not let a hasher Rust was never handed replace the global one', () => {
      const global = setGlobal(inProcess());
      native.setGlobalInProcessTaskHasher.mockClear();

      expect(globalTaskHasherKind(inProcess())).toBeNull();
      expect(globalTaskHasherKind(throughDaemon(() => ({})))).toBeNull();
      expect(globalTaskHasherKind(forwarder())).toBeNull();
      expect(native.setGlobalInProcessTaskHasher).not.toHaveBeenCalled();
      expect(native.setGlobalDaemonTaskHasher).not.toHaveBeenCalled();
      expect(globalTaskHasherKind(global)).toEqual({
        through: 'process',
        plansFromUltracache: false,
      });
    });

    it('should leave a daemon client that is not native to JS', () => {
      expect(globalTaskHasherKind(setGlobal(throughDaemon()))).toBeNull();
    });

    it('should set no global task hasher where Rust does not hash', () => {
      native.experiment = false;

      expect(globalTaskHasherKind(setGlobal(inProcess()))).toBeNull();
      expect(
        globalTaskHasherKind(setGlobal(throughDaemon(() => ({}))))
      ).toBeNull();
      expect(native.setGlobalInProcessTaskHasher).not.toHaveBeenCalled();
      expect(native.setGlobalDaemonTaskHasher).not.toHaveBeenCalled();
    });
  });

  describe('splitInputsIntoSelfAndDependencies', () => {
    it('should identify ^{projectRoot}/**/*.ts as a dependency fileset', () => {
      const result = splitInputsIntoSelfAndDependencies(
        ['^{projectRoot}/**/*.ts'],
        {}
      );
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.ts', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should identify ^{workspaceRoot}/tools/**/* as a dependency fileset', () => {
      const result = splitInputsIntoSelfAndDependencies(
        ['^{workspaceRoot}/tools/**/*'],
        {}
      );
      expect(result.depsFilesets).toEqual([
        { fileset: '{workspaceRoot}/tools/**/*', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should identify ^namedInput as a named input reference (regression test)', () => {
      const result = splitInputsIntoSelfAndDependencies(['^production'], {
        production: ['{projectRoot}/**/*.ts', '!{projectRoot}/**/*.spec.ts'],
      });
      expect(result.depsInputs).toEqual([
        { input: 'production', dependencies: true },
      ]);
      expect(result.depsFilesets).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should handle { fileset: "...", dependencies: true } object form', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [{ fileset: '{projectRoot}/**/*.ts', dependencies: true }],
        {}
      );
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.ts', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('keeps a project selection with dependencies a project selection', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [{ input: 'production', projects: ['app'], dependencies: true }],
        {}
      );
      expect(result.projectInputs).toEqual([
        { input: 'production', projects: ['app'], dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
    });

    it('should handle mixed inputs correctly', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [
          '{projectRoot}/**/*.ts', // self input
          '^{projectRoot}/**/*.json', // dependency fileset
          '^production', // dependency named input
          { fileset: '{workspaceRoot}/config/*', dependencies: true }, // object form dependency fileset
          { input: 'default', dependencies: true }, // object form dependency named input
        ],
        {
          production: ['{projectRoot}/**/*.ts'],
        }
      );

      expect(result.selfInputs).toEqual([{ fileset: '{projectRoot}/**/*.ts' }]);
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.json', dependencies: true },
        { fileset: '{workspaceRoot}/config/*', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([
        { input: 'production', dependencies: true },
        { input: 'default', dependencies: true },
      ]);
    });

    it('should not treat ^{projectRoot} filesets as named inputs', () => {
      // Verify that ^{projectRoot}/**/*.ts is not expanded as if it were a named input
      const result = splitInputsIntoSelfAndDependencies(
        ['^{projectRoot}/**/*.ts'],
        {
          // Even if there's a named input that could theoretically match, it shouldn't be used
          '{projectRoot}/**/*.ts': ['{projectRoot}/src/**/*.ts'],
        }
      );

      // Should be a depsFileset, not expanded via namedInputs
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.ts', dependencies: true },
      ]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should treat ^!{projectRoot} as a named input reference (not a dependency fileset)', () => {
      // Note: Negated patterns like ^!{projectRoot}/**/*.spec.ts are currently
      // treated as named input references because after stripping the ^,
      // the rest (!{projectRoot}...) doesn't start with {projectRoot} or {workspaceRoot}
      const result = splitInputsIntoSelfAndDependencies(
        ['^!{projectRoot}/**/*.spec.ts'],
        {}
      );
      // This is treated as a named input reference, not a dependency fileset
      expect(result.depsInputs).toEqual([
        { input: '!{projectRoot}/**/*.spec.ts', dependencies: true },
      ]);
      expect(result.depsFilesets).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should handle multiple dependency filesets in one inputs array', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [
          '^{projectRoot}/**/*.ts',
          '^{projectRoot}/**/*.json',
          '^{workspaceRoot}/shared/**/*',
        ],
        {}
      );
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.ts', dependencies: true },
        { fileset: '{projectRoot}/**/*.json', dependencies: true },
        { fileset: '{workspaceRoot}/shared/**/*', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
      expect(result.selfInputs).toEqual([]);
    });

    it('should handle self and dependency filesets together', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [
          '{projectRoot}/**/*.ts', // self input
          '^{projectRoot}/**/*.ts', // dependency fileset (same pattern but for deps)
        ],
        {}
      );
      expect(result.selfInputs).toEqual([{ fileset: '{projectRoot}/**/*.ts' }]);
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.ts', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
    });

    it('should handle empty namedInputs (undefined equivalent)', () => {
      const result = splitInputsIntoSelfAndDependencies(
        ['{projectRoot}/**/*.ts', '^{projectRoot}/**/*.json'],
        {}
      );
      expect(result.selfInputs).toEqual([{ fileset: '{projectRoot}/**/*.ts' }]);
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.json', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
    });

    it('should treat { fileset: "..." } without dependencies as a self input', () => {
      const result = splitInputsIntoSelfAndDependencies(
        [{ fileset: '{projectRoot}/**/*.ts' }],
        {}
      );
      // When dependencies is not specified, it should be treated as a self input
      expect(result.selfInputs).toEqual([{ fileset: '{projectRoot}/**/*.ts' }]);
      expect(result.depsFilesets).toEqual([]);
      expect(result.depsInputs).toEqual([]);
    });

    it('should treat object form without dependencies property as a self input (not a dependency fileset)', () => {
      // Verify that the object form { fileset: ... } without dependencies: true
      // is NOT treated as a dependency fileset
      const result = splitInputsIntoSelfAndDependencies(
        [
          { fileset: '{projectRoot}/**/*.ts' }, // no dependencies property
          { fileset: '{projectRoot}/**/*.json', dependencies: true }, // explicit dependencies: true
        ],
        {}
      );
      // The first should be a self input, the second should be a deps fileset
      expect(result.selfInputs).toEqual([{ fileset: '{projectRoot}/**/*.ts' }]);
      expect(result.depsFilesets).toEqual([
        { fileset: '{projectRoot}/**/*.json', dependencies: true },
      ]);
      expect(result.depsInputs).toEqual([]);
    });
  });

  describe('expandNamedInput', () => {
    it('should expand named inputs', () => {
      const expanded = expandNamedInput('c', {
        a: ['a.txt', { fileset: 'myfileset' }],
        b: ['b.txt'],
        c: ['a', { input: 'b' }],
      });
      expect(expanded).toEqual([
        { fileset: 'a.txt' },
        { fileset: 'myfileset' },
        { fileset: 'b.txt' },
      ]);
    });

    it('should throw when an input is not defined"', () => {
      expect(() => expandNamedInput('c', {})).toThrow();
      expect(() =>
        expandNamedInput('b', {
          b: [{ input: 'c' }],
        })
      ).toThrow();
    });

    it('should throw when ^ is used', () => {
      expect(() =>
        expandNamedInput('b', {
          b: ['^c'],
        })
      ).toThrow('namedInputs definitions cannot start with ^');
    });

    it('should treat strings as filesets when no matching inputs', () => {
      const expanded = expandNamedInput('b', {
        b: ['c'],
      });
      expect(expanded).toEqual([{ fileset: 'c' }]);
    });
  });

  describe('expandSingleProjectInputs', () => {
    it('should pass through json inputs unchanged', () => {
      const jsonInput = {
        json: '{workspaceRoot}/tsconfig.base.json',
        fields: ['compilerOptions', 'extends', 'files', 'include'],
      };
      const expanded = expandSingleProjectInputs([jsonInput], {});
      expect(expanded).toEqual([jsonInput]);
    });

    it('should pass through json inputs with excludeFields unchanged', () => {
      const jsonInput = {
        json: '{projectRoot}/package.json',
        excludeFields: ['scripts', 'description'],
      };
      const expanded = expandSingleProjectInputs([jsonInput as any], {});
      expect(expanded).toEqual([jsonInput]);
    });
  });

  describe('filterUsingGlobPatterns', () => {
    it('should OR all positive patterns and AND all negative patterns (when positive and negative patterns)', () => {
      const filtered = filterUsingGlobPatterns(
        'root',
        [
          { file: 'root/a.ts' },
          { file: 'root/b.js' },
          { file: 'root/c.spec.ts' },
          { file: 'root/d.md' },
        ] as any,
        [
          '{projectRoot}/**/*.ts',
          '{projectRoot}/**/*.js',
          '!{projectRoot}/**/*.spec.ts',
          '!{projectRoot}/**/*.md',
        ]
      );

      expect(filtered.map((f) => f.file)).toEqual(['root/a.ts', 'root/b.js']);
    });

    it('should OR all positive patterns and AND all negative patterns (when negative patterns)', () => {
      const filtered = filterUsingGlobPatterns(
        'root',
        [
          { file: 'root/a.ts' },
          { file: 'root/b.js' },
          { file: 'root/c.spec.ts' },
          { file: 'root/d.md' },
        ] as any,
        ['!{projectRoot}/**/*.spec.ts', '!{projectRoot}/**/*.md']
      );

      expect(filtered.map((f) => f.file)).toEqual(['root/a.ts', 'root/b.js']);
    });

    it('should OR all positive patterns and AND all negative patterns (when positive patterns)', () => {
      const filtered = filterUsingGlobPatterns(
        'root',
        [
          { file: 'root/a.ts' },
          { file: 'root/b.js' },
          { file: 'root/c.spec.ts' },
          { file: 'root/d.md' },
        ] as any,
        ['{projectRoot}/**/*.ts', '{projectRoot}/**/*.js']
      );

      expect(filtered.map((f) => f.file)).toEqual([
        'root/a.ts',
        'root/b.js',
        'root/c.spec.ts',
      ]);
    });

    it('should handle projects with the root set to .', () => {
      const filtered = filterUsingGlobPatterns(
        '.',
        [
          { file: 'a.ts' },
          { file: 'b.md' },
          { file: 'dir/a.ts' },
          { file: 'dir/b.md' },
        ] as any,
        ['{projectRoot}/**/*.ts', '!{projectRoot}/**/*.md']
      );

      expect(filtered.map((f) => f.file)).toEqual(['a.ts', 'dir/a.ts']);
    });

    it('should match a root with glob characters literally', () => {
      const files = [
        { file: 'libs/[id]/a.ts' },
        { file: 'libs/[id]/a.spec.ts' },
        { file: 'libs/i/a.ts' },
      ] as any;

      expect(
        filterUsingGlobPatterns('libs/[id]', files.slice(0, 2), [
          '{projectRoot}/**/*',
          '!{projectRoot}/**/*.spec.ts',
        ]).map((f) => f.file)
      ).toEqual(['libs/[id]/a.ts']);
      expect(
        filterUsingGlobPatterns('libs/[id]', files, [
          '{projectRoot}/**/*.ts',
        ]).map((f) => f.file)
      ).toEqual(['libs/[id]/a.ts', 'libs/[id]/a.spec.ts']);
    });
  });
});
