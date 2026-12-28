import { NativeTaskHasherImpl } from './native-task-hasher-impl';
import {
  DaemonBasedTaskHasher,
  daemonHashingOf,
  expandNamedInput,
  expandSingleProjectInputs,
  filterUsingGlobPatterns,
  forwardsTo,
  InProcessTaskHasher,
  nativeHashingOf,
  splitInputsIntoSelfAndDependencies,
  type TaskHasher,
} from './task-hasher';

describe('TaskHasher', () => {
  describe('nativeHashingOf', () => {
    const native = { hasher: 'hasher', planner: 'planner' };
    function inProcess(
      prototype: object = InProcessTaskHasher.prototype,
      fields: object = {}
    ): TaskHasher {
      return Object.assign(Object.create(prototype), {
        taskHasher: Object.assign(
          Object.create(NativeTaskHasherImpl.prototype),
          native
        ),
        ...fields,
      });
    }
    const forwarder = (): TaskHasher => ({
      hashTask: vi.fn(),
      hashTasks: vi.fn(),
      hashTasksUpfront: vi.fn(),
    });

    it("should give the in-process hasher's native hasher and planner", () => {
      expect(nativeHashingOf(inProcess())).toEqual(native);
    });

    it('should see through a wrapper that only forwards', () => {
      expect(nativeHashingOf(forwardsTo(forwarder(), inProcess()))).toEqual(
        native
      );
    });

    it('should leave other hashers to JS', () => {
      expect(nativeHashingOf(forwarder())).toBeNull();
      class Custom extends InProcessTaskHasher {}
      expect(nativeHashingOf(inProcess(Custom.prototype))).toBeNull();
      expect(
        nativeHashingOf(
          forwardsTo(
            forwarder(),
            Object.create(DaemonBasedTaskHasher.prototype)
          )
        )
      ).toBeNull();
    });

    it("should give the run's Ultracache configurations with them", () => {
      const ultracacheConfigurations = { commit: 'c' };
      expect(
        nativeHashingOf(inProcess(undefined, { ultracacheConfigurations }))
      ).toEqual({ ...native, ultracacheConfigurations });
    });
  });

  describe('daemonHashingOf', () => {
    const version = { commit: 'c', fetchedAt: 1 };
    const daemonHasher = (nativeBinding?: () => unknown) =>
      new DaemonBasedTaskHasher(
        { nativeBinding } as any,
        { runner: 'options' },
        version
      );

    it("should give the native daemon client and the hasher's request", () => {
      const client = {};
      const expected = {
        client,
        runnerOptions: { runner: 'options' },
        ultracacheConfigurationsVersion: version,
      };
      expect(daemonHashingOf(daemonHasher(() => client))).toEqual(expected);
      const forwarder = { hashTask: vi.fn(), hashTasks: vi.fn() } as any;
      expect(
        daemonHashingOf(
          forwardsTo(
            forwarder,
            daemonHasher(() => client)
          )
        )
      ).toEqual(expected);
    });

    it('should leave other daemon clients and hashers to JS', () => {
      expect(daemonHashingOf(daemonHasher())).toBeNull();
      class Custom extends DaemonBasedTaskHasher {}
      expect(
        daemonHashingOf(new Custom({ nativeBinding: () => ({}) } as any, {}))
      ).toBeNull();
      expect(
        daemonHashingOf(Object.create(InProcessTaskHasher.prototype))
      ).toBeNull();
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
