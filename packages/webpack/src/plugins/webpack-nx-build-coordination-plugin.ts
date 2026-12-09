import { exec } from 'child_process';
import type { Compiler } from 'webpack';
import { daemonClient } from '@nx/devkit/internals/project-graph';
import { BatchFunctionRunner } from '@nx/devkit/internals/executors';
import { isDaemonEnabled } from '@nx/devkit/project-graph';
import { output } from '@nx/devkit/utils';

type PluginOptions = {
  skipInitialBuild?: boolean;
  skipWatchingDeps?: boolean;
};

export class WebpackNxBuildCoordinationPlugin {
  private currentlyRunning: 'none' | 'nx-build' | 'webpack-build' = 'none';
  private buildCmdProcess: ReturnType<typeof exec> | null = null;

  constructor(buildCmd: string);
  /**
   * @deprecated Use the constructor with the `options` parameter instead.
   */
  constructor(buildCmd: string, skipInitialBuild?: boolean);
  constructor(buildCmd: string, options?: PluginOptions);
  constructor(
    private readonly buildCmd: string,
    skipInitialBuildOrOptions?: boolean | PluginOptions
  ) {
    const options =
      typeof skipInitialBuildOrOptions === 'boolean'
        ? { skipInitialBuild: skipInitialBuildOrOptions }
        : skipInitialBuildOrOptions;

    if (!options?.skipInitialBuild) {
      this.buildChangedProjects();
    }
    if (!options?.skipWatchingDeps) {
      if (isDaemonEnabled()) {
        this.startWatchingBuildableLibs();
      } else {
        output.warn({
          title:
            'Nx Daemon is not enabled. Buildable libs will not be rebuilt on file changes.',
        });
      }
    }
  }

  apply(compiler: Compiler) {
    compiler.hooks.beforeCompile.tapPromise(
      'IncrementalDevServerPlugin',
      async () => {
        while (this.currentlyRunning === 'nx-build') {
          await sleep(50);
        }
        this.currentlyRunning = 'webpack-build';
      }
    );
    compiler.hooks.done.tapPromise('IncrementalDevServerPlugin', async () => {
      this.currentlyRunning = 'none';
    });
  }

  async startWatchingBuildableLibs() {
    const unregisterFileWatcher = await this.createFileWatcher();

    process.on('exit', () => {
      unregisterFileWatcher();
    });
  }

  async buildChangedProjects() {
    while (this.currentlyRunning === 'webpack-build') {
      await sleep(50);
    }
    this.currentlyRunning = 'nx-build';
    try {
      return await new Promise<void>((res) => {
        const buildCmdProcess = exec(this.buildCmd, {
          windowsHide: true,
        });
        this.buildCmdProcess = buildCmdProcess;

        buildCmdProcess.stdout?.pipe(process.stdout);
        buildCmdProcess.stderr?.pipe(process.stderr);
        this.buildCmdProcess.on('exit', () => {
          res();
        });
        this.buildCmdProcess.on('error', () => {
          res();
        });
      });
    } finally {
      this.currentlyRunning = 'none';
      this.buildCmdProcess = null;
    }
  }

  private createFileWatcher() {
    const runner = new BatchFunctionRunner(() => this.buildChangedProjects());
    return daemonClient.registerFileWatcher(
      {
        watchProjects: 'all',
      },
      (err, data) => {
        if (err === 'reconnecting') {
          // Silent - daemon restarts automatically on lockfile changes
          return;
        } else if (err === 'reconnected') {
          // Silent - reconnection succeeded
          return;
        } else if (err === 'closed') {
          output.error({
            title: 'Failed to reconnect to daemon after multiple attempts',
          });
          process.exit(1);
        } else if (err) {
          output.error({
            title: `Watch error: ${err?.message ?? 'Unknown'}`,
          });
        }

        if (this.buildCmdProcess) {
          this.buildCmdProcess.kill(2);
          this.buildCmdProcess = null;
        }
        if (!data) {
          return;
        }
        // Queue a build
        runner.enqueue(data.changedProjects, data.changedFiles);
      }
    );
  }
}

function sleep(time: number) {
  return new Promise((resolve) => setTimeout(resolve, time));
}
