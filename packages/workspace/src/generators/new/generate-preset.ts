import { addDependenciesToPackageJson, Tree } from '@nx/devkit';
import { Preset } from '../utils/presets';
import {
  angularCliVersion,
  nxVersion,
  typescriptVersion,
} from '../../utils/versions';
import { NormalizedSchema } from './new';
import { join } from 'path';
import yargsParser from 'yargs-parser';
import { fork, ForkOptions } from 'child_process';
import { getNxRequirePaths } from '@nx/devkit/internal';

export type PresetDependencies = ReturnType<typeof getPresetDependencies>;

export function addPresetDependencies(
  host: Tree,
  options: NormalizedSchema,
  presetDependencies: PresetDependencies
) {
  const { dependencies, dev } = presetDependencies;
  return addDependenciesToPackageJson(
    host,
    withVersions(dependencies),
    withVersions(dev),
    join(options.directory, 'package.json'),
    true
  );
}

function withVersions(
  deps: Record<string, string | null | undefined>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(deps).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
}

// Bootstrap dependencies need build script decisions before generation.
// pnpm 10 also needs decisions for packages added during preset generation.
const presetDependencyBuildScripts: Record<string, Record<string, boolean>> = {
  '@nx/angular-rspack': {
    // Its @nx/angular-rspack-compiler dependency patches `@angular/build`
    // versions below 20.2.0, so that one has to run. The rest come from the
    // compiler's `@angular/build` and `@rsbuild/core` peers.
    '@nx/angular-rspack-compiler': true,
    'core-js': false,
    esbuild: false,
    lmdb: false,
    'msgpackr-extract': false,
    '@parcel/watcher': false,
  },
  // @nx/express and @nx/nest depend on @nx/node, which depends on @nx/jest.
  // Its jest-resolve range floats, so it lands on jest 30.5 or later, which
  // brings unrs-resolver and, through jest-haste-map, @parcel/watcher.
  '@nx/express': { '@parcel/watcher': false, 'unrs-resolver': false },
  '@nx/jest': { '@parcel/watcher': false, 'unrs-resolver': false },
  '@nx/nest': { '@parcel/watcher': false, 'unrs-resolver': false },
  '@nx/node': { '@parcel/watcher': false, 'unrs-resolver': false },
  // Both optionally depend on @nx/detox, which depends on @nx/jest. pnpm
  // installs optionalDependencies by default.
  '@nx/expo': { '@parcel/watcher': false, 'unrs-resolver': false },
  '@nx/react-native': { '@parcel/watcher': false, 'unrs-resolver': false },
  // Both depend on sass, which pulls in @parcel/watcher.
  '@nx/rspack': { '@parcel/watcher': false },
  '@nx/webpack': { '@parcel/watcher': false },
};

export function getPresetBuildScripts(
  options: NormalizedSchema,
  { dependencies, dev }: PresetDependencies
): Record<string, boolean> {
  // The conditional entries are keyed unconditionally and left `undefined` when
  // they don't apply, so the version is what says a package gets installed.
  const declared: Record<string, string | undefined> = {
    ...dependencies,
    ...dev,
  };

  const buildScripts: Record<string, boolean> = {};
  for (const pkg of Object.keys(declared)) {
    if (declared[pkg]) {
      Object.assign(buildScripts, presetDependencyBuildScripts[pkg]);
    }
  }

  if (
    (options.preset === Preset.AngularMonorepo ||
      options.preset === Preset.AngularStandalone) &&
    options.bundler === 'rspack'
  ) {
    Object.assign(
      buildScripts,
      presetDependencyBuildScripts['@nx/angular-rspack']
    );
  }

  // A third-party preset's install script is unvetted, and pnpm 10 does not run
  // it today, so deny it rather than opting in on pnpm 11.
  if (options.isCustomPreset) {
    buildScripts[options.preset] = false;
  }

  return buildScripts;
}

export function generatePreset(host: Tree, opts: NormalizedSchema) {
  const parsedArgs = yargsParser(process.argv, {
    boolean: ['interactive'],
    default: {
      interactive: true,
    },
  });

  const newWorkspaceRoot = join(host.root, opts.directory);
  const forkOptions: ForkOptions = {
    stdio: 'inherit',
    cwd: newWorkspaceRoot,
  };
  const nxInstallationPaths = getNxRequirePaths(newWorkspaceRoot);
  const nxBinForNewWorkspaceRoot = require.resolve('nx/bin/nx', {
    paths: nxInstallationPaths,
  });
  const args = getPresetArgs(opts);

  return new Promise<void>((resolve, reject) => {
    // This needs to be `fork` instead of `spawn` because `spawn` is failing on Windows with pnpm + yarn
    // The root cause is unclear. Spawn causes the `@nx/workspace:preset` generator to be called twice
    // and the second time it fails with `Project {projectName} already exists.`
    fork(nxBinForNewWorkspaceRoot, args, forkOptions).on(
      'close',
      (code: number) => {
        if (code === 0) {
          resolve();
        } else {
          const message = 'Workspace creation failed, see above.';
          reject(new Error(message));
        }
      }
    );
  });

  function getPresetArgs(options: NormalizedSchema) {
    // supported presets
    return getDefaultArgs(options);
  }

  function getDefaultArgs(opts: NormalizedSchema) {
    return [
      `g`,
      `@nx/workspace:preset`,
      `--name=${opts.appName}`,
      opts.style ? `--style=${opts.style}` : null,
      opts.linter ? `--linter=${opts.linter}` : null,
      opts.preset ? `--preset=${opts.preset}` : null,
      opts.bundler ? `--bundler=${opts.bundler}` : null,
      opts.framework ? `--framework=${opts.framework}` : null,
      opts.docker ? `--docker=${opts.docker}` : null,
      opts.js ? `--js` : null,
      opts.nextAppDir ? '--nextAppDir=true' : '--nextAppDir=false',
      opts.nextSrcDir ? '--nextSrcDir=true' : '--nextSrcDir=false',
      opts.packageManager ? `--packageManager=${opts.packageManager}` : null,
      opts.standaloneApi !== undefined
        ? `--standaloneApi=${opts.standaloneApi}`
        : null,
      parsedArgs.interactive ? '--interactive=true' : '--interactive=false',
      opts.routing !== undefined ? `--routing=${opts.routing}` : null,
      opts.useReactRouter !== undefined
        ? `--useReactRouter=${opts.useReactRouter}`
        : null,
      opts.unitTestRunner !== undefined
        ? `--unitTestRunner=${opts.unitTestRunner}`
        : null,
      opts.e2eTestRunner !== undefined
        ? `--e2eTestRunner=${opts.e2eTestRunner}`
        : null,
      opts.ssr ? `--ssr` : null,
      opts.prefix !== undefined ? `--prefix=${opts.prefix}` : null,
      opts.zoneless
        ? `--zoneless`
        : opts.zoneless === false
          ? `--no-zoneless`
          : null,
      opts.nxCloudToken ? `--nxCloudToken=${opts.nxCloudToken}` : null,
      opts.formatter ? `--formatter=${opts.formatter}` : null,
      opts.skipInstall ? `--skipInstall` : null,
      opts.workspaces !== false ? `--workspaces` : `--no-workspaces`,
      opts.useProjectJson ? `--useProjectJson` : null,
    ].filter((e): e is string => !!e);
  }
}

// `typescript` is pinned here rather than left to `@nx/js:init` so it lands in
// package.json before the first install. Otherwise npm resolves the unbounded
// `typescript` peer of tools like ts-loader to a version Nx doesn't support.
export function getPresetDependencies({
  preset,
  presetVersion,
  bundler,
  e2eTestRunner,
  js,
}: NormalizedSchema) {
  switch (preset) {
    // Generates no project, but a plugin installed later (`npm i -D
    // @nx/webpack`) brings such a peer and hoists that typescript unless the
    // pin is already in package.json.
    case Preset.Apps:
      return {
        dependencies: {},
        dev: { '@nx/js': nxVersion, typescript: typescriptVersion },
      };

    // Generates no project, so `@nx/js:init` never runs to add typescript
    // and pinning it here would be net-new. The preset generator itself does
    // run - it sets up the chosen formatter.
    case Preset.NPM:
      return { dependencies: {}, dev: { '@nx/js': nxVersion } };

    case Preset.TS:
    case Preset.TsStandalone:
      return {
        dependencies: {},
        dev: {
          '@nx/js': nxVersion,
          // ts-standalone prompts for JS vs TS; mirror `@nx/js:init`, which
          // skips typescript when `js` is set.
          typescript: js ? undefined : typescriptVersion,
        },
      };

    case Preset.AngularMonorepo:
    case Preset.AngularStandalone:
      return {
        dependencies: {},
        dev: {
          '@angular-devkit/core': angularCliVersion,
          '@nx/angular': nxVersion,
          '@nx/rspack': bundler === 'rspack' ? nxVersion : undefined,
          typescript: typescriptVersion,
        },
      };

    case Preset.Express:
      return {
        dependencies: {},
        dev: { '@nx/express': nxVersion, typescript: typescriptVersion },
      };

    case Preset.Nest:
      return {
        dependencies: {},
        dev: { '@nx/nest': nxVersion, typescript: typescriptVersion },
      };

    case Preset.NextJs:
    case Preset.NextJsStandalone:
      return {
        dependencies: { '@nx/next': nxVersion },
        dev: { typescript: typescriptVersion },
      };

    case Preset.VueMonorepo:
    case Preset.VueStandalone:
      return {
        dependencies: {},
        dev: {
          '@nx/vue': nxVersion,
          '@nx/cypress': e2eTestRunner === 'cypress' ? nxVersion : undefined,
          '@nx/playwright':
            e2eTestRunner === 'playwright' ? nxVersion : undefined,
          '@nx/vite': nxVersion,
          typescript: typescriptVersion,
        },
      };

    case Preset.Nuxt:
    case Preset.NuxtStandalone:
      return {
        dependencies: {},
        dev: {
          '@nx/nuxt': nxVersion,
          '@nx/cypress': e2eTestRunner === 'cypress' ? nxVersion : undefined,
          '@nx/playwright':
            e2eTestRunner === 'playwright' ? nxVersion : undefined,
          typescript: typescriptVersion,
        },
      };

    case Preset.ReactMonorepo:
    case Preset.ReactStandalone:
      return {
        dependencies: {},
        dev: {
          '@nx/react': nxVersion,
          '@nx/cypress': e2eTestRunner === 'cypress' ? nxVersion : undefined,
          '@nx/playwright':
            e2eTestRunner === 'playwright' ? nxVersion : undefined,
          '@nx/jest': bundler !== 'vite' ? nxVersion : undefined,
          '@nx/vite': bundler === 'vite' ? nxVersion : undefined,
          '@nx/webpack': bundler === 'webpack' ? nxVersion : undefined,
          typescript: typescriptVersion,
        },
      };

    case Preset.ReactNative:
      return {
        dependencies: {},
        dev: { '@nx/react-native': nxVersion, typescript: typescriptVersion },
      };

    case Preset.Expo:
      return {
        dependencies: {},
        dev: { '@nx/expo': nxVersion, typescript: typescriptVersion },
      };

    case Preset.WebComponents:
      return {
        dependencies: {},
        dev: { '@nx/web': nxVersion, typescript: typescriptVersion },
      };

    case Preset.NodeStandalone:
    case Preset.NodeMonorepo:
      return {
        dependencies: {},
        dev: {
          '@nx/node': nxVersion,
          '@nx/webpack': bundler === 'webpack' ? nxVersion : undefined,
          typescript: typescriptVersion,
        },
      };

    default: {
      return {
        dev: {},
        dependencies: { [preset]: presetVersion },
      };
    }
  }
}
