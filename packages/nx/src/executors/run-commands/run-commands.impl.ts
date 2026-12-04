import * as pc from 'picocolors';
import yargsParser from 'yargs-parser';
import { ExecutorContext } from '../../config/misc-interfaces';
import type { Task } from '../../config/task-graph';
import { isTuiEnabled } from '../../tasks-runner/is-tui-enabled';
import { PseudoTerminal } from '../../tasks-runner/pseudo-terminal';
import { resolveTokens } from '../../tasks-runner/tokens';
import { createTaskId } from '../../tasks-runner/utils';
import { NoopChildProcess } from '../../tasks-runner/running-tasks/noop-child-process';
import {
  calculateCwd,
  ParallelRunningTasks,
  processEnv,
  runSingleCommandWithPseudoTerminal,
  SeriallyRunningTasks,
} from './running-tasks';
import { logger } from '../../utils/logger';
import { isAlreadyQuoted, needsShellQuoting } from '../../utils/shell-quoting';

export const LARGE_BUFFER = 1024 * 1000000;
export type Json = {
  [k: string]: any;
};

export interface RunCommandsCommandOptions {
  command: string;
  forwardAllArgs?: boolean;
  /**
   * description was added to allow users to document their commands inline,
   * it is not intended to be used as part of the execution of the command.
   */
  description?: string;
  prefix?: string;
  prefixColor?: string;
  color?: string;
  bgColor?: string;
}

export interface RunCommandsOptions extends Json {
  command?: string | string[];
  commands?: Array<RunCommandsCommandOptions | string>;
  color?: boolean;
  parallel?: boolean;
  readyWhen?: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  forwardAllArgs?: boolean; // default is true
  args?: string | string[];
  envFile?: string;
  __unparsed__: string[];
  usePty?: boolean;
  streamOutput?: boolean;
  tty?: boolean;
}

const propKeys = [
  'command',
  'commands',
  'color',
  'no-color',
  'parallel',
  'no-parallel',
  'readyWhen',
  'readyWhenStatus',
  'cwd',
  'args',
  'envFile',
  '__unparsed__',
  'env',
  'usePty',
  'streamOutput',
  'verbose',
  'forwardAllArgs',
  'tty',
];

export interface NormalizedRunCommandsOptions extends RunCommandsOptions {
  commands: Array<RunCommandsCommandOptions>;
  unknownOptions?: {
    [k: string]: any;
  };
  parsedArgs: {
    [k: string]: any;
  };
  unparsedCommandArgs?: {
    [k: string]: string | string[];
  };
  args?: string;
  readyWhenStatus: { stringToMatch: string; found: boolean }[];
}

export default async function (
  options: RunCommandsOptions,
  context: ExecutorContext
): Promise<{
  success: boolean;
  terminalOutput: string;
}> {
  const task = await runCommands(options, context);
  const results = await task.getResults();
  return {
    ...results,
    success: results.code === 0,
  };
}

export async function runCommands(
  options: RunCommandsOptions,
  context: ExecutorContext,
  task?: Pick<Task, 'id' | 'ultracache' | 'continuous'>,
  baseEnv?: NodeJS.ProcessEnv,
  warn: (message: string) => void = (message) => logger.warn(message)
) {
  // The orchestrator's in-process path passes the task with a stub context,
  // so prefer it.
  const resolvedTaskId =
    task?.id ??
    createTaskId(
      String(context.projectName),
      String(context.targetName),
      context.configurationName
    );
  let env: NodeJS.ProcessEnv;
  const normalized = normalizeOptions(
    options,
    () =>
      (env ??= processEnv(
        options.color,
        calculateCwd(options.cwd, context),
        options.env ?? {},
        options.envFile,
        baseEnv
      )),
    resolvedTaskId,
    warn
  );

  if (normalized.readyWhenStatus.length && !normalized.parallel) {
    throw new Error(
      'ERROR: Bad executor config for run-commands - "readyWhen" can only be used when "parallel=true".'
    );
  }

  if (
    normalized.commands.find(
      (c: any) => c.prefix || c.prefixColor || c.color || c.bgColor
    ) &&
    !options.parallel
  ) {
    throw new Error(
      'ERROR: Bad executor config for run-commands - "prefix", "prefixColor", "color" and "bgColor" can only be set when "parallel=true".'
    );
  }

  // Handle empty commands array - return immediately with success
  if (normalized.commands.length === 0) {
    return new NoopChildProcess({ code: 0, terminalOutput: '' });
  }

  const isSingleCommand = normalized.commands.length === 1;

  const usePseudoTerminal =
    (isSingleCommand || !options.parallel) && PseudoTerminal.isSupported();

  const isSingleCommandAndCanUsePseudoTerminal =
    isSingleCommand &&
    usePseudoTerminal &&
    process.env.NX_NATIVE_COMMAND_RUNNER !== 'false' &&
    !normalized.commands[0].prefix &&
    normalized.usePty;

  const tuiEnabled = isTuiEnabled();

  try {
    // `runExecutor` can name a target the task graph does not hold, hence the
    // project lookup; `convert-nx-executor` has neither graph, and only then
    // is the config unknowable, which counts as tracked and discrete.
    // `projectGraph` is typed as present, but `convert-nx-executor` passes
    // null for both graphs.
    const targetConfiguration =
      context.projectName && context.targetName
        ? context.projectGraph?.nodes?.[context.projectName]?.data.targets?.[
            context.targetName
          ]
        : undefined;
    const resolvedTask = task ??
      context.taskGraph?.tasks?.[resolvedTaskId] ?? {
        id: resolvedTaskId,
        ultracache: targetConfiguration?.ultracache,
        continuous: targetConfiguration?.continuous,
      };
    // The pseudo terminal runner ignores readyWhen, which keeps a continuous
    // task running past the match. A discrete task must end there.
    const usePtyRunner =
      isSingleCommandAndCanUsePseudoTerminal &&
      (!normalized.readyWhenStatus.length || resolvedTask.continuous === true);
    const runningTask = usePtyRunner
      ? await runSingleCommandWithPseudoTerminal(
          normalized,
          context,
          resolvedTask,
          baseEnv
        )
      : options.parallel
        ? new ParallelRunningTasks(normalized, context, resolvedTask, baseEnv)
        : new SeriallyRunningTasks(
            normalized,
            context,
            tuiEnabled,
            resolvedTask,
            baseEnv
          );
    return runningTask;
  } catch (e) {
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(e);
    }
    throw new Error(
      `ERROR: Something went wrong in run-commands - ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/** Commands the native orchestrator runs itself, on a pty or plain processes */
export interface PlainCommandsPlan {
  commands: string[];
  /** The `> command` line `RunningNodeProcess` prints first */
  headers: string[];
  cwd: string;
  env: Record<string, string>;
  /** `ParallelRunningTasks` runs them, or `SeriallyRunningTasks` */
  parallel: boolean;
  /** For a pty, as `runSingleCommandWithPseudoTerminal` passes it */
  tty?: boolean;
  /** Each command's `addColorAndPrefix` options */
  styles: Pick<
    RunCommandsCommandOptions,
    'prefix' | 'prefixColor' | 'color' | 'bgColor'
  >[];
  readyWhen: string[];
  /** `NX_PREFIX_OUTPUT`: the project whose name starts each streamed line */
  prefix?: string;
}

/**
 * What `runCommands` would run through `ParallelRunningTasks` or
 * `SeriallyRunningTasks` when `usePty` is off. Undefined on Windows, or when
 * it would throw or has nothing to run.
 */
export function planPlainCommands(
  options: RunCommandsOptions,
  taskId: string,
  root: string,
  baseEnv: NodeJS.ProcessEnv,
  warn: (message: string) => void = (message) => logger.warn(message)
): PlainCommandsPlan | undefined {
  if (process.platform === 'win32' || options.usePty) {
    return undefined;
  }
  const commands =
    options.command !== undefined ? [options.command] : options.commands;
  if (!commands?.length) {
    return undefined;
  }
  const cwd = calculateCwd(options.cwd, { root } as ExecutorContext);
  let env: NodeJS.ProcessEnv;
  const childEnv = () =>
    (env ??= processEnv(
      options.color,
      cwd,
      options.env ?? {},
      options.envFile,
      baseEnv
    ));
  const warnings: string[] = [];
  const normalized = normalizeOptions(options, childEnv, taskId, (message) =>
    warnings.push(message)
  );
  // `normalizeOptions` sets it for a lone `command`
  const parallel = !!normalized.parallel;
  const readyWhen = normalized.readyWhenStatus.map((s) => s.stringToMatch);
  const styles = normalized.commands.map(
    ({ prefix, prefixColor, color, bgColor }) => ({
      // Run-commands tests it for truth; the schema's enums reject empty colors
      prefix: prefix || undefined,
      prefixColor,
      color,
      bgColor,
    })
  );
  // `runCommands` warns, then throws for these
  if (
    !parallel &&
    (readyWhen.length > 0 ||
      styles.some((s) => s.prefix || s.prefixColor || s.color || s.bgColor))
  ) {
    return undefined;
  }
  warnings.forEach((message) => warn(message));
  const plainEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(childEnv())) {
    if (value !== undefined) plainEnv[key] = String(value);
  }
  return {
    commands: normalized.commands.map((c) => c.command),
    headers: normalized.commands.map(
      (c) => pc.dim('> ') + c.command + '\r\n\r\n'
    ),
    cwd,
    env: plainEnv,
    parallel,
    tty: options.tty,
    styles,
    readyWhen,
  };
}

function normalizeOptions(
  options: RunCommandsOptions,
  env: () => NodeJS.ProcessEnv,
  taskId: string,
  warn: (message: string) => void
): NormalizedRunCommandsOptions {
  if (options.readyWhen && typeof options.readyWhen === 'string') {
    options.readyWhenStatus = [
      { stringToMatch: options.readyWhen, found: false },
    ];
  } else {
    options.readyWhenStatus =
      (options.readyWhen as string[])?.map((stringToMatch) => ({
        stringToMatch,
        found: false,
      })) ?? [];
  }

  if (options.command) {
    options.commands = [
      {
        command: Array.isArray(options.command)
          ? options.command.join(' ')
          : options.command,
      },
    ];
    options.parallel = options.readyWhenStatus?.length > 0;
  } else {
    if (!options.commands) {
      throw new Error(
        'ERROR: Bad executor config for run-commands - either "command" or "commands" must be set.'
      );
    }
    // Copies, since `command` is rewritten below and the graph shares these
    options.commands = options.commands.map((c) =>
      typeof c === 'string' ? { command: c } : { ...c }
    );
  }

  Object.assign(options, normalizeArgs(options));

  const normalized = options as NormalizedRunCommandsOptions;
  let forwardsUnknownOptions = false;
  normalized.commands.forEach((c) => {
    const forwardAllArgs = c.forwardAllArgs ?? options.forwardAllArgs ?? true;
    forwardsUnknownOptions ||=
      c.command.indexOf('{args.') === -1 &&
      (c.command.indexOf('{args}') > -1 || forwardAllArgs);
    c.command = interpolateArgsIntoCommand(
      c.command,
      normalized,
      forwardAllArgs,
      env
    );
  });
  if (forwardsUnknownOptions) {
    for (const option of droppedUnknownOptions(normalized)) {
      warn(
        `Option "${option}" was not forwarded to the command for ${taskId} because its value is an object or array. Use "args" to pass extra values to the command.`
      );
    }
  }
  return normalized;
}

/** The options `interpolateArgsIntoCommand` reads, from the task's options. */
export function normalizeArgs(
  options: RunCommandsOptions
): Pick<
  NormalizedRunCommandsOptions,
  | 'args'
  | 'parsedArgs'
  | '__unparsed__'
  | 'unknownOptions'
  | 'unparsedCommandArgs'
> {
  const args = Array.isArray(options.args)
    ? options.args.join(' ')
    : options.args;
  const unparsedCommandArgs = yargsParser(options.__unparsed__, {
    configuration: {
      'parse-numbers': false,
      'parse-positional-numbers': false,
      'dot-notation': false,
      'camel-case-expansion': false,
    },
  });
  const unknownOptions = Object.keys(options)
    .filter(
      (p) => propKeys.indexOf(p) === -1 && unparsedCommandArgs[p] === undefined
    )
    .reduce<Record<string, unknown>>((m, c) => ((m[c] = options[c]), m), {});

  return {
    args,
    __unparsed__: options.__unparsed__,
    unknownOptions,
    parsedArgs: parseArgs(unparsedCommandArgs, unknownOptions, args),
    unparsedCommandArgs,
  };
}

export function interpolateArgsIntoCommand(
  command: string,
  opts: Pick<
    NormalizedRunCommandsOptions,
    | 'args'
    | 'parsedArgs'
    | '__unparsed__'
    | 'unknownOptions'
    | 'unparsedCommandArgs'
  >,
  forwardAllArgs: boolean,
  env: () => NodeJS.ProcessEnv = () => process.env
): string {
  if (command.indexOf('{args.') > -1 && command.indexOf('{args}') > -1) {
    throw new Error(
      'Command should not contain both {args} and {args.*} values. Please choose one to use.'
    );
  }
  if (command.indexOf('{args.') > -1) {
    return resolveTokens(command, {
      isToken: (name) => name === 'args',
      // Overrides are parsed without dot-notation, so `{args.a.b}` reads the
      // `--a.b` override
      read: (_, path) =>
        path !== undefined && Object.hasOwn(opts.parsedArgs, path)
          ? opts.parsedArgs[path]
          : undefined,
      env: { read: env },
      noValue: () => '',
    });
  } else if (command.indexOf('{args}') > -1) {
    const regex = /{args}/g;
    const args = [
      ...unknownOptionsToArgsArray(opts),
      ...unparsedOptionsToArgsArray(opts),
    ];
    const argsString = `${args.join(' ')} ${opts.args ?? ''}`;
    return command.replace(regex, argsString);
  } else if (forwardAllArgs) {
    let args = '';
    if (Object.keys(opts.unknownOptions ?? {}).length > 0) {
      const unknownOptionsArgs = unknownOptionsToArgsArray(opts).join(' ');
      if (unknownOptionsArgs) {
        args += ` ${unknownOptionsArgs}`;
      }
    }
    if (opts.args) {
      args += ` ${opts.args}`;
    }
    if (opts.__unparsed__?.length > 0) {
      const filteredParsedOptions = unparsedOptionsToArgsArray(opts);
      if (filteredParsedOptions.length > 0) {
        args += ` ${filteredParsedOptions.join(' ')}`;
      }
    }
    return `${command}${args}`;
  } else {
    return command;
  }
}

// `null` unsets an option, so it is skipped without a warning. A dotted flag
// such as `--a.b=1` reaches the command through `__unparsed__`.
function droppedUnknownOptions(
  opts: Pick<
    NormalizedRunCommandsOptions,
    'parsedArgs' | 'unknownOptions' | 'unparsedCommandArgs'
  >
) {
  const unparsedKeys = Object.keys(opts.unparsedCommandArgs ?? {});
  const unknownOptions = opts.unknownOptions ?? {};
  return Object.keys(unknownOptions).filter(
    (k) =>
      typeof unknownOptions[k] === 'object' &&
      unknownOptions[k] !== null &&
      opts.parsedArgs[k] === unknownOptions[k] &&
      !unparsedKeys.some((u) => u.startsWith(`${k}.`))
  );
}

function unknownOptionsToArgsArray(
  opts: Pick<
    NormalizedRunCommandsOptions,
    | 'args'
    | 'parsedArgs'
    | '__unparsed__'
    | 'unknownOptions'
    | 'unparsedCommandArgs'
  >
) {
  const unknownOptions = opts.unknownOptions ?? {};
  return Object.keys(unknownOptions)
    .filter(
      (k) =>
        typeof unknownOptions[k] !== 'object' &&
        opts.parsedArgs[k] === unknownOptions[k]
    )
    .map((k) => `--${k}=${unknownOptions[k]}`)
    .map(wrapArgIntoQuotesIfNeeded);
}

function unparsedOptionsToArgsArray(
  opts: Pick<
    NormalizedRunCommandsOptions,
    | 'args'
    | 'parsedArgs'
    | '__unparsed__'
    | 'unknownOptions'
    | 'unparsedCommandArgs'
  >
) {
  const filteredParsedOptions = filterPropKeysFromUnParsedOptions(
    opts.__unparsed__,
    opts.parsedArgs
  );
  if (filteredParsedOptions.length > 0) {
    return rejoinQuotedFragments(filteredParsedOptions).map(
      wrapArgIntoQuotesIfNeeded
    );
  }
  return [];
}

/**
 * Rejoin shell word-split fragments of quoted values.
 *
 * When a CLI arg like --config \'{"env":"val"}\' is passed through execSync,
 * the shell word-splits on spaces, producing separate argv entries:
 *   ['--config', '\'{"env":"i', 'am', 'here"}\'']
 *
 * These fragments need to be rejoined before quoting logic processes them,
 * otherwise individual fragments get incorrectly re-quoted.
 */
function rejoinQuotedFragments(args: string[]): string[] {
  const result: string[] = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    const quoteChar =
      arg.length > 1 && (arg[0] === "'" || arg[0] === '"') ? arg[0] : null;
    if (quoteChar && !arg.endsWith(quoteChar)) {
      // Start of a word-split quoted value — collect until closing quote
      const fragments = [arg];
      let found = false;
      i++;
      while (i < args.length) {
        fragments.push(args[i]);
        if (args[i].endsWith(quoteChar)) {
          found = true;
          i++;
          break;
        }
        i++;
      }
      if (found) {
        result.push(fragments.join(' '));
      } else {
        // No matching close quote — push fragments as-is
        result.push(...fragments);
      }
    } else {
      result.push(arg);
      i++;
    }
  }
  return result;
}

function parseArgs(
  unparsedCommandArgs: { [k: string]: string },
  unknownOptions: Record<string, unknown>,
  args?: string
) {
  if (!args) {
    return { ...unknownOptions, ...unparsedCommandArgs };
  }

  return {
    ...unknownOptions,
    ...yargsParser(args.replace(/(^"|"$)/g, ''), {
      configuration: { 'camel-case-expansion': true },
    }),
    ...unparsedCommandArgs,
  };
}

/**
 * This function filters out the prop keys from the unparsed options
 * @param __unparsed__ e.g. ['--prop1', 'value1', '--prop2=value2', '--args=test']
 * @param unparsedCommandArgs e.g. { prop1: 'value1', prop2: 'value2', args: 'test'}
 * @returns filtered options that are not part of the propKeys array e.g. ['--prop1', 'value1', '--prop2=value2']
 */
function filterPropKeysFromUnParsedOptions(
  __unparsed__: string[],
  parseArgs: {
    [k: string]: string | string[];
  } = {}
): string[] {
  const parsedOptions = [];
  for (let index = 0; index < __unparsed__.length; index++) {
    const element = __unparsed__[index];
    if (element.startsWith('--')) {
      const key = element.replace('--', '');
      if (element.includes('=')) {
        // key can be in the format of --key=value or --key.subkey=value (e.g. env.foo=bar)
        if (!propKeys.includes(key.split('=')[0].split('.')[0])) {
          // check if the key is part of the propKeys array
          parsedOptions.push(element);
        }
      } else {
        // check if the next element is a value for the key
        if (propKeys.includes(key)) {
          if (
            index + 1 < __unparsed__.length &&
            parseArgs[key] &&
            __unparsed__[index + 1].toString() === parseArgs[key].toString()
          ) {
            index++; // skip the next element
          }
        } else {
          parsedOptions.push(element);
        }
      }
    } else {
      parsedOptions.push(element);
    }
  }
  return parsedOptions;
}

function wrapArgIntoQuotesIfNeeded(arg: string): string {
  if (arg.includes('=')) {
    // Split only on first '=' to handle values containing '='
    const eqIndex = arg.indexOf('=');
    const key = arg.substring(0, eqIndex);
    const value = arg.substring(eqIndex + 1);
    if (
      key.startsWith('--') &&
      needsShellQuoting(value) &&
      !isAlreadyQuoted(value)
    ) {
      // Escape any existing double quotes in the value before wrapping
      const escaped = value.replace(/"/g, '\\"');
      return `${key}="${escaped}"`;
    }
    return arg;
  } else if (needsShellQuoting(arg) && !isAlreadyQuoted(arg)) {
    // Escape any existing double quotes in the value before wrapping
    const escaped = arg.replace(/"/g, '\\"');
    return `"${escaped}"`;
  } else {
    return arg;
  }
}
