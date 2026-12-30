import { spawn } from 'child_process';
import { WatcherFailedError } from '../../daemon/client/ts-client';
import { daemonClient } from '../../daemon/client';
import type { ChangedFile } from '../../daemon/message-types/messages';
import { DaemonMismatchError } from '../../daemon/client/daemon-socket-messenger';
import { normalizeWatchGlobs } from '../../daemon/server/file-watching/glob-filter';
import { output } from '../../utils/output';
import { isErrorLike } from '../../utils/is-error-like';
import { emitReadySignal } from '../../tasks-runner/readiness/ready-signal';
import { CONTINUOUS_DEPENDENCY_ENV } from '../../tasks-runner/task-env';

export interface WatchArguments {
  projects?: string[];
  all?: boolean;
  includeDependencies?: boolean;
  includeGlobalWorkspaceFiles?: boolean;
  /**
   * Glob patterns for changed file paths that should re-trigger the watched
   * command. A changed file must match at least one include pattern to count.
   * When omitted, all files are included.
   *
   * Patterns are anchored at the workspace root and matched against
   * workspace-root-relative paths, so `**\/*.ts` matches anywhere while
   * `*.ts` only matches the workspace root itself. Negated (`!`) patterns are
   * rejected — use {@link WatchArguments.excludeFiles} instead.
   */
  includeFiles?: string[];
  /**
   * Glob patterns for changed file paths that should never re-trigger the
   * watched command. A file matching any exclude pattern is always ignored,
   * even if it matched an include pattern.
   *
   * These are file globs, not project names — use
   * {@link WatchArguments.projects} to choose which projects are watched.
   * Anchoring and negation follow the same rules as
   * {@link WatchArguments.includeFiles}.
   */
  excludeFiles?: string[];
  verbose?: boolean;
  command?: string;
  initialRun?: boolean;

  projectNameEnvName?: string;
  fileChangesEnvName?: string;
}

const DEFAULT_PROJECT_NAME_ENV = 'NX_PROJECT_NAME';
const DEFAULT_FILE_CHANGES_ENV = 'NX_FILE_CHANGES';

export class BatchFunctionRunner {
  private running = false;

  private pendingProjects = new Set<string>();
  private pendingFiles = new Set<string>();

  protected get _verbose() {
    return process.env.NX_VERBOSE_LOGGING === 'true';
  }

  private get hasPending() {
    return this.pendingProjects.size > 0 || this.pendingFiles.size > 0;
  }

  constructor(
    private callback: (
      projects: Set<string>,
      files: Set<string>
    ) => Promise<unknown>
  ) {}

  enqueue(projectNames: string[], fileChanges: ChangedFile[]) {
    projectNames.forEach((projectName) => {
      this.pendingProjects.add(projectName);
    });
    fileChanges.forEach((fileChange) => {
      this.pendingFiles.add(fileChange.path);
    });

    return this.process(true);
  }

  private async process(runAnyway: boolean) {
    if (!this.running && (this.hasPending || runAnyway)) {
      this.running = true;

      // Clone the pending projects and files before clearing
      const projects = new Set(this.pendingProjects);
      const files = new Set(this.pendingFiles);

      // Clear the pending projects and files
      this.pendingProjects.clear();
      this.pendingFiles.clear();

      return this.callback(projects, files).then(() => {
        this.running = false;
        this.process(false);
      });
    } else {
      this._verbose &&
        this.running &&
        output.logSingleLine('waiting for function to finish executing');

      this._verbose &&
        !this.hasPending &&
        output.logSingleLine('no more function to process');
    }
  }
}

class BatchCommandRunner extends BatchFunctionRunner {
  constructor(
    private command: string,
    private projectNameEnv: string = DEFAULT_PROJECT_NAME_ENV,
    private fileChangesEnv: string = DEFAULT_FILE_CHANGES_ENV
  ) {
    super((projects, files) => {
      // process all pending commands together
      const envs = this.createCommandEnvironments(projects, files);

      return this.run(envs);
    });
  }

  private createCommandEnvironments(
    projects: Set<string>,
    files: Set<string>
  ): Record<string, string>[] {
    const commandsToRun = [];

    if (projects.size > 0) {
      projects.forEach((projectName) => {
        commandsToRun.push({
          [this.projectNameEnv]: projectName,
          [this.fileChangesEnv]: Array.from(files).join(' '),
        });
      });
    } else {
      commandsToRun.push({
        [this.projectNameEnv]: '',
        [this.fileChangesEnv]: Array.from(files).join(' '),
      });
    }

    return commandsToRun;
  }

  async run(envs: Record<string, string>[]) {
    this._verbose &&
      output.logSingleLine(
        'about to run commands with these environments: ' + JSON.stringify(envs)
      );

    return Promise.all(
      envs.map((env) => {
        return new Promise<void>((resolve) => {
          const commandExec = spawn(this.command, {
            stdio: 'inherit',
            shell: true,
            cwd: process.cwd(),
            env: {
              ...process.env,
              [this.projectNameEnv]: env[this.projectNameEnv],
              [this.fileChangesEnv]: env[this.fileChangesEnv],
            },
            windowsHide: true,
          });
          commandExec.on('close', () => {
            resolve();
          });
          commandExec.on('exit', () => {
            resolve();
          });
        });
      })
    ).then((r) => {
      this._verbose &&
        output.logSingleLine('running complete, processing the next batch');
      return r;
    });
  }
}

export async function watch(args: WatchArguments) {
  const projectReplacementRegex = new RegExp(
    args.projectNameEnvName ?? DEFAULT_PROJECT_NAME_ENV,
    'g'
  );

  const command = args.command ?? '';

  if (!daemonClient.enabled()) {
    // With --initialRun, dependents expect the command to have run.
    if (process.env[CONTINUOUS_DEPENDENCY_ENV] && !args.initialRun) {
      output.warn({
        title:
          'The Nx Daemon is not running, so file changes will not be watched.',
      });
      // Exiting would fail the tasks that depend on this one.
      emitReadySignal();
      setInterval(() => {}, 2 ** 30);
      return new Promise<void>(() => {});
    }
    output.error({
      title:
        'Daemon is not running. The watch command is not supported without the Nx Daemon.',
    });
    process.exit(1);
  }

  if (
    args.includeGlobalWorkspaceFiles &&
    command.match(projectReplacementRegex)
  ) {
    output.error({
      title: 'Invalid command',
      bodyLines: [
        'The command you provided has a replacement for projects ($NX_PROJECT_NAME), but you are also including global workspace files.',
        'You cannot use a replacement for projects when including global workspace files because there will be scenarios where there are file changes not associated with a project.',
      ],
    });
    process.exit(1);
  }

  let includeFiles: string[] | undefined;
  let excludeFiles: string[] | undefined;
  try {
    includeFiles = normalizeWatchGlobs(args.includeFiles, '--includeFiles');
    excludeFiles = normalizeWatchGlobs(args.excludeFiles, '--excludeFiles');
  } catch (e) {
    output.error({ title: isErrorLike(e) ? e.message : String(e) });
    process.exit(1);
  }

  args.verbose &&
    output.logSingleLine('running with args: ' + JSON.stringify(args));
  args.verbose && output.logSingleLine('starting watch process');

  const whatToWatch = args.all ? 'all' : (args.projects ?? []);

  const batchQueue = new BatchCommandRunner(
    command,
    args.projectNameEnvName,
    args.fileChangesEnvName
  );

  // Run the command initially if requested
  if (args.initialRun) {
    args.verbose && output.logSingleLine('running command initially...');

    const initialProjects = args.all
      ? [] // When using --all, we don't need to pass specific projects
      : args.projects || [];

    // Execute the initial run
    await batchQueue.enqueue(initialProjects, []);
  }

  // Echoed unconditionally, not behind --verbose: when a pattern matches
  // nothing the command simply never runs, and the terminal is otherwise
  // silent forever. Seeing the patterns as the daemon received them, next to
  // the anchoring rule, is what turns "nx watch is hung" into "I typed
  // `*.ts`".
  if (includeFiles?.length || excludeFiles?.length) {
    output.note({
      title: 'Watching with file filters',
      bodyLines: [
        ...(includeFiles?.length
          ? [`includeFiles: ${includeFiles.map((p) => `"${p}"`).join(' ')}`]
          : []),
        ...(excludeFiles?.length
          ? [`excludeFiles: ${excludeFiles.map((p) => `"${p}"`).join(' ')}`]
          : []),
        'Patterns are matched against workspace-root-relative paths, so use "**/*.ts" rather than "*.ts" to match nested files.',
      ],
    });
  }

  await daemonClient.registerFileWatcher(
    {
      watchProjects: whatToWatch,
      includeDependencies: args.includeDependencies,
      includeGlobalWorkspaceFiles: args.includeGlobalWorkspaceFiles,
      includeFiles,
      excludeFiles,
    },
    async (err, data) => {
      if (err === 'reconnecting') {
        // Silent - daemon restarts automatically on lockfile changes
        return;
      } else if (err === 'reconnected') {
        // Silent - reconnection succeeded
        return;
      } else if (err === 'closed') {
        output.error({
          title: 'Failed to reconnect to daemon after multiple attempts',
          bodyLines: ['Please restart your watch command.'],
        });
        process.exit(1);
      } else if (err instanceof DaemonMismatchError) {
        output.error({
          title: err.message,
        });
        process.exit(1);
      } else if (err instanceof WatcherFailedError) {
        output.error({
          title: 'The Nx Daemon stopped watching for file changes',
          bodyLines: [
            err.message,
            'On Linux this is usually the inotify watch limit. See https://askubuntu.com/questions/1088272/inotify-add-watch-failed-no-space-left-on-device',
            'Please restart your watch command.',
          ],
        });
        process.exit(1);
      } else if (err !== null) {
        output.error({
          title: 'Watch error',
          bodyLines: [
            'An error occurred during the watch process:',
            err.message,
          ],
        });
        // `data` is null on the error path; falling through dereferences it.
        return;
      }
      if (!data) {
        return;
      }

      // Only pass the projects to the queue if the command has a replacement for projects
      if (command.match(projectReplacementRegex)) {
        batchQueue.enqueue(data.changedProjects, data.changedFiles);
      } else {
        batchQueue.enqueue([], data.changedFiles);
      }
    }
  );
  emitReadySignal();
  args.verbose && output.logSingleLine('watch process waiting...');

  // Keep the process alive while watching for file changes
  // The file watcher callbacks will handle incoming events
  // The process will exit when Ctrl+C is pressed or if the connection closes
  await new Promise(() => {});
}
