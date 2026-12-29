import type { Mock } from 'vitest';
import { getPruneTargets } from './create-targets';
import { PNPM_MAJOR_RUNTIME_INPUT } from '@nx/js/internal';

vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  detectPackageManager: vi.fn(),
}));
// The real lookup reads the lockfile on disk and probes `bun --version`.
vi.mock('@nx/js', async () => {
  const actual = await vi.importActual<any>('@nx/js');
  return { ...actual, getLockFileName: vi.fn(actual.getLockFileName) };
});

// Stub the pruning step so the fixture's own lockfile content drives the
// artifacts; the fixture root carries the lockfile the read resolves to.
vi.mock('nx/src/plugins/js/lock-file/project-graph-pruning', async () => ({
  ...(await vi.importActual<any>(
    'nx/src/plugins/js/lock-file/project-graph-pruning'
  )),
  pruneProjectGraph: vi.fn((graph) => graph),
}));
const { stringifyPnpmLockfile } = vi.hoisted(() => ({
  stringifyPnpmLockfile: vi.fn(),
}));
vi.mock('nx/src/plugins/js/lock-file/pnpm-parser', async () => ({
  ...(await vi.importActual<any>('nx/src/plugins/js/lock-file/pnpm-parser')),
  stringifyPnpmLockfile,
}));

import { detectPackageManager } from '@nx/devkit';
import { getLockFileName } from '@nx/js';
import { generatePrunedDeployOutput } from '@nx/devkit/internal';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';

// True when `writtenFile` (workspace-root-relative, forward-slashed) sits at or
// under one of the `{workspaceRoot}/...` output globs the prune targets declare.
function coveredByDeclaredOutput(
  writtenFile: string,
  declaredOutputs: string[]
): boolean {
  return declaredOutputs.some((output) => {
    const declared = output.replace('{workspaceRoot}/', '');
    return writtenFile === declared || writtenFile.startsWith(`${declared}/`);
  });
}

describe('getPruneTargets', () => {
  afterEach(() => vi.resetAllMocks());

  it('declares the pnpm-workspace.yaml, patches, and local_path_modules outputs on pnpm', () => {
    // The prune-lockfile executor emits pnpm-workspace.yaml (pnpm 11+ settings),
    // any `pnpm patch` files under patches/, and non-workspace local-path deps
    // under local_path_modules/; all must be declared outputs or a cache replay
    // drops them.
    (detectPackageManager as Mock).mockReturnValue('pnpm');

    const targets = getPruneTargets('build', 'dist/my-app');

    expect(targets['prune-lockfile'].outputs).toEqual([
      '{workspaceRoot}/dist/my-app/package.json',
      '{workspaceRoot}/dist/my-app/pnpm-lock.yaml',
      '{workspaceRoot}/dist/my-app/pnpm-workspace.yaml',
      '{workspaceRoot}/dist/my-app/patches',
      '{workspaceRoot}/dist/my-app/local_path_modules',
    ]);
  });

  it('hashes the root pnpm install settings on pnpm', () => {
    // allowBuilds and supportedArchitectures come from these two files and are
    // recorded nowhere in the lockfile, so without them in the hash a revoked
    // approval replays the previous artifact.
    (detectPackageManager as Mock).mockReturnValue('pnpm');

    const targets = getPruneTargets('build', 'dist/my-app');

    expect(targets['prune-lockfile'].inputs).toEqual([
      'default',
      '^default',
      '{workspaceRoot}/pnpm-workspace.yaml',
      '{workspaceRoot}/package.json',
      PNPM_MAJOR_RUNTIME_INPUT,
    ]);
  });

  it('hashes the full pnpm version for copy-workspace-modules on pnpm', () => {
    (detectPackageManager as Mock).mockReturnValue('pnpm');

    const targets = getPruneTargets('build', 'dist/my-app');

    expect(targets['copy-workspace-modules'].inputs).toEqual([
      'default',
      '^default',
      { json: '{workspaceRoot}/package.json', fields: ['packageManager'] },
      { runtime: 'pnpm --version' },
    ]);
  });

  it.each(['npm', 'yarn', 'bun'])(
    'keeps the default inputs for copy-workspace-modules on %s',
    (packageManager) => {
      (detectPackageManager as Mock).mockReturnValue(packageManager);

      const targets = getPruneTargets('build', 'dist/my-app');

      expect(targets['copy-workspace-modules'].inputs).toBeUndefined();
    }
  );

  it.each(['bun.lock', 'bun.lockb'])(
    'declares the text bun.lock, the patches and local_path_modules outputs and hashes the root package.json on Bun (%s)',
    (rootLockFile) => {
      (detectPackageManager as Mock).mockReturnValue('bun');
      (getLockFileName as Mock).mockReturnValue(rootLockFile);

      const targets = getPruneTargets('build', 'dist/my-app');

      expect(targets['prune-lockfile'].outputs).toEqual([
        '{workspaceRoot}/dist/my-app/package.json',
        '{workspaceRoot}/dist/my-app/bun.lock',
        '{workspaceRoot}/dist/my-app/patches',
        '{workspaceRoot}/dist/my-app/local_path_modules',
      ]);
      expect(targets['prune-lockfile'].inputs).toEqual([
        'default',
        '^default',
        '{workspaceRoot}/package.json',
      ]);
    }
  );

  it('declares only package.json and the lockfile on npm', () => {
    (detectPackageManager as Mock).mockReturnValue('npm');

    const targets = getPruneTargets('build', 'dist/my-app');

    expect(targets['prune-lockfile'].outputs).toEqual([
      '{workspaceRoot}/dist/my-app/package.json',
      '{workspaceRoot}/dist/my-app/package-lock.json',
    ]);
    // npm reads none of those settings, so the target keeps nx's default hash.
    expect(targets['prune-lockfile'].inputs).toBeUndefined();
  });

  // The prune-lockfile executor ships non-workspace local-path deps (a file:
  // tarball/directory or a link: target) into the output under
  // local_path_modules/. Those destinations must be covered by a declared
  // prune-lockfile output, or a cache replay on a fresh machine restores only
  // the declared files and the pruned deploy loses the vendored dependency.
  it('declares outputs covering the local-path artifacts the prune-lockfile executor writes', () => {
    (detectPackageManager as Mock).mockReturnValue('pnpm');

    const workspaceRoot = mkdtempSync(join(tmpdir(), 'nx-prune-outputs-'));
    try {
      const outputPath = 'dist/my-app';
      const outputDir = join(workspaceRoot, outputPath);
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(
        join(workspaceRoot, 'package.json'),
        JSON.stringify({ name: 'root', packageManager: 'pnpm@11.2.2' })
      );
      // The marker proves the prune read this fixture's lockfile rather than
      // the one belonging to the checkout the test runs in.
      writeFileSync(
        join(workspaceRoot, 'pnpm-lock.yaml'),
        'FIXTURE_ROOT_LOCKFILE'
      );

      // A vendored file: directory dependency outside the pnpm workspace glob.
      // Its source lives at its original workspace path; the pruned lockfile
      // records it relocated under local_path_modules/ (as prune-lockfile emits).
      mkdirSync(join(workspaceRoot, 'vendor/dir'), { recursive: true });
      writeFileSync(
        join(workspaceRoot, 'vendor/dir/package.json'),
        JSON.stringify({ name: 'dir-dep', version: '1.0.0', main: 'index.js' })
      );
      writeFileSync(
        join(workspaceRoot, 'vendor/dir/index.js'),
        'module.exports = {};'
      );
      stringifyPnpmLockfile.mockReturnValue(
        [
          "lockfileVersion: '9.0'",
          '',
          'packages:',
          '',
          '  dir-dep@file:local_path_modules/vendor/dir:',
          '    resolution: {directory: local_path_modules/vendor/dir, type: directory}',
          '',
        ].join('\n')
      );

      generatePrunedDeployOutput(
        { name: 'my-app', version: '1.0.0' },
        { nodes: {}, dependencies: {}, externalNodes: {} },
        'apps/my-app',
        { outputDirectory: outputDir, packageManager: 'pnpm', workspaceRoot }
      );

      const [, prunedFrom, , resolvedFrom] =
        stringifyPnpmLockfile.mock.calls[0];
      expect(prunedFrom).toBe('FIXTURE_ROOT_LOCKFILE');
      expect(resolvedFrom).toBe(workspaceRoot);

      const declaredOutputs = getPruneTargets('build', outputPath)[
        'prune-lockfile'
      ].outputs;

      const writtenFiles: string[] = [];
      const collect = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const absolute = join(dir, entry);
          if (statSync(absolute).isDirectory()) {
            collect(absolute);
          } else {
            writtenFiles.push(
              relative(workspaceRoot, absolute).split(sep).join('/')
            );
          }
        }
      };
      collect(outputDir);

      // The vendored tree is what the declared outputs have to cover, so the
      // check is only meaningful once it has actually shipped.
      expect(writtenFiles).toContain(
        `${outputPath}/local_path_modules/vendor/dir/index.js`
      );
      const uncovered = writtenFiles.filter(
        (file) => !coveredByDeclaredOutput(file, declaredOutputs)
      );
      expect(uncovered).toEqual([]);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
