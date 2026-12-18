/**
 * A `readyWhen` that calls `waitForDevServer` from `module` when the task
 * runs, with the config's file name, when given, and then `literals` as its
 * arguments.
 */
export function getReadyCheckReadyWhen(
  module: string,
  configFileName?: string,
  ...literals: string[]
): { command: string; interval: number } {
  // Unquoted in the command, as no quoting works in every shell
  if (configFileName !== undefined && !/^[\w.-]+$/.test(configFileName)) {
    throw new Error(`Unsupported config file name: ${configFileName}`);
  }
  const args = [
    ...(configFileName === undefined ? [] : ['process.argv[1]']),
    ...literals.map((literal) => `'${literal}'`),
  ].join(', ');
  return {
    command: `node -e "require('${module}').waitForDevServer(${args})"${
      configFileName === undefined ? '' : ` ${configFileName}`
    }`,
    // Each attempt starts node, and loads the config when there is one
    interval: 1000,
  };
}
