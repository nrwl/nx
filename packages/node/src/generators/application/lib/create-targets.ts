import {
  joinPathFragments,
  ProjectConfiguration,
  Tree,
  TargetConfiguration,
  detectPackageManager,
} from '@nx/devkit';
import {
  getProjectSourceRoot,
  PNPM_MAJOR_RUNTIME_INPUT,
} from '@nx/js/internal';
import { NormalizedSchema } from './normalized-schema';
import { getLockFileName } from '@nx/js';

export function getEsBuildConfig(
  tree: Tree,
  project: ProjectConfiguration,
  options: NormalizedSchema
): TargetConfiguration & { executor: string } {
  const sourceRoot = getProjectSourceRoot(project, tree);
  return {
    executor: '@nx/esbuild:esbuild',
    outputs: ['{options.outputPath}'],
    defaultConfiguration: 'production',
    options: {
      platform: 'node',
      outputPath: options.outputPath,
      // Use CJS for Node apps for widest compatibility.
      format: ['cjs'],
      bundle: false,
      main: joinPathFragments(
        sourceRoot,
        'main' + (options.js ? '.js' : '.ts')
      ),
      tsConfig: joinPathFragments(options.appProjectRoot, 'tsconfig.app.json'),
      assets: [joinPathFragments(sourceRoot, 'assets')],
      generatePackageJson: options.isUsingTsSolutionConfig ? undefined : true,
      esbuildOptions: {
        sourcemap: true,
        // Generate CJS files as .js so imports can be './foo' rather than './foo.cjs'.
        outExtension: { '.js': '.js' },
      },
    },
    configurations: {
      development: {},
      production: {
        ...(options.docker && { generateLockfile: true }),
        esbuildOptions: {
          sourcemap: false,
          // Generate CJS files as .js so imports can be './foo' rather than './foo.cjs'.
          outExtension: { '.js': '.js' },
        },
      },
    },
  };
}

export function getServeConfig(options: NormalizedSchema): TargetConfiguration {
  return {
    continuous: true,
    executor: '@nx/js:node',
    defaultConfiguration: 'development',
    // Run build, which includes dependency on "^build" by default, so the first run
    // won't error out due to missing build artifacts.
    dependsOn: ['build'],
    options: {
      buildTarget: `${options.name}:build`,
      // Even though `false` is the default, set this option so users know it
      // exists if they want to always run dependencies during each rebuild.
      runBuildTargetDependencies: false,
    },
    configurations: {
      development: {
        buildTarget: `${options.name}:build:development`,
      },
      production: {
        buildTarget: `${options.name}:build:production`,
      },
    },
  };
}

export function getPruneTargets(
  buildTarget: string,
  outputPath: string
): {
  prune: TargetConfiguration;
  'prune-lockfile': TargetConfiguration;
  'copy-workspace-modules': TargetConfiguration;
} {
  const packageManager = detectPackageManager() ?? 'npm';
  // The executor writes only the text bun.lock, which a workspace on the binary
  // bun.lockb gets once it switches, so a Bun target declares that file.
  const lockFileName =
    packageManager === 'bun'
      ? 'bun.lock'
      : (getLockFileName(packageManager) ?? 'package-lock.json');
  const pruneLockfileOutputs = [
    `{workspaceRoot}/${joinPathFragments(outputPath, 'package.json')}`,
    `{workspaceRoot}/${joinPathFragments(outputPath, lockFileName)}`,
  ];
  let pruneLockfileInputs: TargetConfiguration['inputs'] | undefined;
  if (packageManager === 'pnpm') {
    // Beside the pruned lockfile the executor emits a settings-only
    // pnpm-workspace.yaml, a `pnpm patch` workspace emits the referenced `.patch`
    // files under `patches/`, and any non-workspace local-path deps (`file:`
    // tarballs/dirs, `link:` targets) ship under `local_path_modules/`; declare
    // all three so a cache replay restores them and native build-script
    // approvals, patches, or vendored dependencies are not silently dropped.
    // The last two are declared for any pnpm since the generator can't know
    // whether the workspace uses them; Nx tolerates absent outputs.
    pruneLockfileOutputs.push(
      `{workspaceRoot}/${joinPathFragments(outputPath, 'pnpm-workspace.yaml')}`,
      `{workspaceRoot}/${joinPathFragments(outputPath, 'patches')}`,
      `{workspaceRoot}/${joinPathFragments(outputPath, 'local_path_modules')}`
    );
    // The build approvals and `supportedArchitectures` those artifacts carry are
    // recorded nowhere in the lockfile, so without the root files in the hash a
    // revoked approval replays the previous artifact, and the ambient pnpm
    // major (probed at hash time) decides which emitted file carries them.
    // `default` and `^default` keep what an undeclared `inputs` would have
    // hashed. Deliberately coarser than the settings-narrowed json input the
    // bundler build targets use: over-invalidating this small, rarely-run task
    // costs nothing.
    pruneLockfileInputs = [
      'default',
      '^default',
      `{workspaceRoot}/pnpm-workspace.yaml`,
      `{workspaceRoot}/package.json`,
      PNPM_MAJOR_RUNTIME_INPUT,
    ];
  } else if (packageManager === 'bun') {
    // A `bun patch` workspace emits the referenced `.patch` files under
    // `patches/`, and any non-workspace local-path deps ship under
    // `local_path_modules/`; both are declared so a cache replay restores
    // them. The patches and trusted install scripts the output declares come
    // from the root package.json, which nothing else in the hash covers.
    pruneLockfileOutputs.push(
      `{workspaceRoot}/${joinPathFragments(outputPath, 'patches')}`,
      `{workspaceRoot}/${joinPathFragments(outputPath, 'local_path_modules')}`
    );
    pruneLockfileInputs = [
      'default',
      '^default',
      `{workspaceRoot}/package.json`,
    ];
  }
  return {
    'prune-lockfile': {
      dependsOn: [buildTarget],
      cache: true,
      executor: '@nx/js:prune-lockfile',
      ...(pruneLockfileInputs ? { inputs: pruneLockfileInputs } : {}),
      outputs: pruneLockfileOutputs,
      options: {
        buildTarget,
      },
    },
    'copy-workspace-modules': {
      dependsOn: [buildTarget],
      cache: true,
      ...(packageManager === 'pnpm'
        ? {
            // The pnpm version decides how a `link:` dependency is rewritten.
            inputs: [
              'default',
              '^default',
              {
                json: '{workspaceRoot}/package.json',
                fields: ['packageManager'],
              },
            ],
          }
        : {}),
      outputs: [
        `{workspaceRoot}/${joinPathFragments(outputPath, 'workspace_modules')}`,
      ],
      executor: '@nx/js:copy-workspace-modules',
      options: {
        buildTarget,
      },
    },
    prune: {
      dependsOn: ['prune-lockfile', 'copy-workspace-modules'],
      executor: 'nx:noop',
    },
  };
}
