import {
  addDependenciesToPackageJson,
  readNxJson,
  Tree,
  updateNxJson,
} from '@nx/devkit/generators';
import { detectPackageManager } from '@nx/devkit/workspace';
import { acknowledgeBuildScripts } from '@nx/devkit/internals/workspace';
import { nxVersion } from '../../../utils/versions';
import { getNuxtDependenciesVersionsToInstall } from '../../../utils/version-utils';
import { InitSchema } from '../schema';

export async function updateDependencies(host: Tree, schema: InitSchema) {
  const nuxtVersions = await getNuxtDependenciesVersionsToInstall(host);

  // The nuxt toolchain (nitropack, @unhead/bundler) depends on esbuild, whose
  // install script only validates the prebuilt binary that ships as an optional
  // dependency.
  acknowledgeBuildScripts(host, detectPackageManager(host.root), {
    esbuild: false,
  });

  return addDependenciesToPackageJson(
    host,
    {},
    {
      '@nx/nuxt': nxVersion,
      nuxt: nuxtVersions.nuxt,
      '@nx/vite': nxVersion,
    },
    undefined,
    schema.keepExistingVersions ?? true
  );
}

export function addVitestTargetDefaults(tree: Tree) {
  const nxJson = readNxJson(tree) ?? {};

  const namedInputs = nxJson.namedInputs;
  const productionFileSet = namedInputs?.production;
  if (namedInputs && productionFileSet) {
    productionFileSet.push(
      '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
      '!{projectRoot}/tsconfig.spec.json'
    );

    namedInputs.production = Array.from(new Set(productionFileSet));
  }

  updateNxJson(tree, nxJson);
}

export function addPlugin(tree: Tree) {
  const nxJson = readNxJson(tree) ?? {};
  nxJson.plugins ??= [];

  let hasNxNuxtPlugin = false;
  let hasNxVitePlugin = false;

  for (const plugin of nxJson.plugins) {
    if (
      typeof plugin === 'string'
        ? plugin === '@nx/nuxt/plugin'
        : plugin.plugin === '@nx/nuxt/plugin'
    ) {
      hasNxNuxtPlugin = true;
    }
    if (
      typeof plugin === 'string'
        ? plugin === '@nx/vite/plugin'
        : plugin.plugin === '@nx/vite/plugin'
    ) {
      hasNxVitePlugin = true;
    }
  }

  if (!hasNxNuxtPlugin) {
    nxJson.plugins.push({
      plugin: '@nx/nuxt/plugin',
      options: {
        buildTargetName: 'build',
        serveTargetName: 'serve',
        serveStaticTargetName: 'serve-static',
      },
    });
  }

  if (!hasNxVitePlugin) {
    nxJson.plugins.push({
      plugin: '@nx/vite/plugin',
      options: {
        buildTargetName: 'build',
        previewTargetName: 'preview',
        testTargetName: 'test',
        serveTargetName: 'serve',
        serveStaticTargetName: 'serve-static',
      },
    });
  }

  updateNxJson(tree, nxJson);
}
