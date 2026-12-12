import { createTreeWithEmptyWorkspace } from 'nx/src/generators/testing-utils/create-tree-with-empty-workspace';
import type { Tree } from 'nx/src/generators/tree';
import { formatFiles } from './format-files';
import { visitNotIgnoredFiles } from './visit-not-ignored-files';

// devkit's `nx` peer spans a major either side, so it runs against an nx that
// predates the ignore checkers. Those reach devkit as `undefined` rather than as
// a load failure, so without a guard the first call is `undefined is not a
// function` thrown from inside whatever generator happened to run.
//
// The names stripped are the whole contract of this file. The factory repeats
// them as a literal because vitest hoists it above this declaration, so
// `guards the simulation itself` compares the mock's *effect* against this list
// rather than trusting either copy - drift in either direction fails. That is
// the hole the sibling formatter skew spec had, which let it certify a version
// of nx that never existed.
//
// A checker added later belongs in both lists, and in
// `assertNxSupportsIgnoreCheckers` too if it becomes the symbol that probes for.
const ABSENT_ON_OLDER_NX = [
  'createGitIgnoreChecker',
  'createOxfmtIgnoreChecker',
  'createPrettierIgnoreChecker',
] as const;

vi.mock('nx/src/devkit-internals/generators', async () => {
  const actual = await vi.importActual<any>(
    'nx/src/devkit-internals/generators'
  );
  const olderNx = { ...actual };
  for (const name of [
    'createGitIgnoreChecker',
    'createOxfmtIgnoreChecker',
    'createPrettierIgnoreChecker',
  ]) {
    // `undefined`, not deleted: vitest throws on reading an export its mock
    // factory did not return, where an older nx's CJS module reads as
    // `undefined`.
    olderNx[name] = undefined;
  }
  return olderNx;
});

describe('ignore checkers against an nx without them', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('guards the simulation itself', async () => {
    const actual = await vi.importActual<any>(
      'nx/src/devkit-internals/generators'
    );
    const mocked: any = await import('nx/src/devkit-internals/generators');

    const stripped = Object.keys(actual)
      .filter((name) => mocked[name] === undefined)
      .sort();
    expect(stripped).toEqual([...ABSENT_ON_OLDER_NX].sort());
    // Something must survive, or the mock is testing an empty module.
    expect(mocked.isUsingPrettierInTree).toBeDefined();
  });

  // The two callers degrade in opposite directions on purpose.

  it('should fail the walk by name rather than with a TypeError', () => {
    // Without a checker nothing is ignored, so the walk would descend into
    // node_modules and hand a migration every file in it. Failing beats that.
    tree.write('src/a.ts', '');

    expect(() => visitNotIgnoredFiles(tree, '', () => {})).toThrow(
      /does not export the ignore checkers.*nx migrate latest/s
    );
  });

  it('should still format, filtering nothing, rather than failing', async () => {
    // Filtering nothing is what this nx pairing always did, so a generator that
    // formats is the right answer here - not one that refuses to run. The
    // fixture leaves the default oxfmt config in place, so this runs the oxfmt
    // arm; the sibling formatter skew spec covers the prettier one.
    tree.write('.gitignore', 'ignored.ts\n');
    tree.write('ignored.ts', 'const   x   =   1');

    await expect(formatFiles(tree)).resolves.toBeUndefined();
    // The `.gitignore` above is what makes this "filtering nothing" rather than
    // "did not throw" - with a checker it would come back untouched.
    expect(tree.read('ignored.ts', 'utf-8')).toBe('const x = 1;\n');
  });
});
