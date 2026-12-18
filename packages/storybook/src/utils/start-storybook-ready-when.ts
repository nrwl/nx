/**
 * The readyWhen of `@storybook/angular:start-storybook` targets, which report
 * no URL to signal. As in the builder, a non-empty SBCONFIG_PORT or
 * SBCONFIG_HOSTNAME replaces the option, and 9009 and localhost are defaults.
 */
export function getStartStorybookReadyWhen() {
  return {
    port: '{env.SBCONFIG_PORT ?? options.port ?? 9009}',
    host: '{env.SBCONFIG_HOSTNAME ?? options.host ?? localhost}',
  };
}
