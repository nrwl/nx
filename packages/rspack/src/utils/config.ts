import type { ExecutorContext } from '@nx/devkit/executors';
import type { Configuration } from '@rspack/core';
import type { NormalizedRspackExecutorSchema } from '../executors/rspack/schema';
import { warnRspackComposeHelpersDeprecation } from './deprecation';

export const nxRspackComposablePlugin = 'nxRspackComposablePlugin';

export function isNxRspackComposablePlugin(
  a: unknown
): a is AsyncNxComposableRspackPlugin {
  return (
    (typeof a === 'object' || typeof a === 'function') &&
    a !== null &&
    nxRspackComposablePlugin in a &&
    a[nxRspackComposablePlugin] === true
  );
}

export interface NxRspackExecutionContext {
  options: NormalizedRspackExecutorSchema;
  context: ExecutorContext;
  configuration?: string;
}

export interface NxComposableRspackPlugin {
  (config: Configuration, ctx: NxRspackExecutionContext): Configuration;
}

export interface AsyncNxComposableRspackPlugin {
  (
    config: Configuration,
    ctx: NxRspackExecutionContext
  ): Configuration | Promise<Configuration>;
}

// TODO(v25): remove the inert config-helper stubs in this file (NXC-5164).
/**
 * @deprecated Use `NxAppRspackPlugin` from `@nx/rspack/app-plugin` (or `NxReactRspackPlugin`
 * from `@nx/rspack/react-plugin`).
 * This inert stub will be removed in Nx v25.
 */
export function composePlugins(
  ..._plugins: (
    | NxComposableRspackPlugin
    | AsyncNxComposableRspackPlugin
    | Promise<NxComposableRspackPlugin | AsyncNxComposableRspackPlugin>
  )[]
) {
  warnRspackComposeHelpersDeprecation();
  return Object.assign(
    async (
      config: Configuration = {},
      ctx?: NxRspackExecutionContext
    ): Promise<Configuration> => {
      // Only the legacy Nx executor passes a config; CLIs pass (env, argv).
      return ctx?.context && typeof ctx.context === 'object' ? config : {};
    },
    { [nxRspackComposablePlugin]: true }
  );
}

/**
 * @deprecated Use `NxAppRspackPlugin` from `@nx/rspack/app-plugin` (or `NxReactRspackPlugin`
 * from `@nx/rspack/react-plugin`).
 * This inert stub will be removed in Nx v25.
 */
export function composePluginsSync(..._plugins: NxComposableRspackPlugin[]) {
  warnRspackComposeHelpersDeprecation();
  return Object.assign(
    (
      config: Configuration = {},
      ctx?: NxRspackExecutionContext
    ): Configuration => {
      // Only the legacy Nx executor passes a config; CLIs pass (env, argv).
      return ctx?.context && typeof ctx.context === 'object' ? config : {};
    },
    { [nxRspackComposablePlugin]: true }
  );
}
