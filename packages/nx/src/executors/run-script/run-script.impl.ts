import { spawn } from 'child_process';
import * as path from 'path';
import { killProcessTreeGraceful } from '../../utils/kill-process-tree';
import type { ExecutorContext } from '../../config/misc-interfaces';
import {
  createPseudoTerminal,
  PseudoTerminal,
} from '../../tasks-runner/pseudo-terminal';
import { hasExited, whenStdioClosed } from '../../utils/child-process';
import { getPackageManagerCommand } from '../../utils/package-manager';
import { wrapArgIntoQuotesIfNeeded } from '../../utils/shell-quoting';

export interface RunScriptOptions {
  script: string;
  __unparsed__: string[];
}

export default async function (
  options: RunScriptOptions,
  context: ExecutorContext
) {
  const pm = getPackageManagerCommand();
  try {
    if (!context.projectName) {
      throw new Error('run-script requires a project');
    }
    let command = pm.run(
      options.script,
      options.__unparsed__.map(wrapArgIntoQuotesIfNeeded).join(' ')
    );
    let cwd = path.join(
      context.root,
      context.projectsConfigurations.projects[context.projectName].root
    );

    let env = process.env;
    // when running nx through npx with node_modules installed with npm, the path gets modified to include the full workspace path with the node_modules folder
    // This causes issues when running in a pty process, so we filter out the node_modules paths from the PATH
    // Since the command here will be run with the package manager script command, the path will be modified again within the PTY process itself.
    let filteredPath =
      env.PATH?.split(path.delimiter)
        .filter((p) => !p.startsWith(path.join(context.root, 'node_modules')))
        .join(path.delimiter) ?? '';
    env.PATH = filteredPath;

    if (PseudoTerminal.isSupported()) {
      await ptyProcess(command, cwd, env);
    } else {
      await nodeProcess(command, cwd, env);
    }
    return { success: true };
  } catch (e) {
    return { success: false };
  }
}

function nodeProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise<void>((res, rej) => {
    let cp = spawn(command, [], {
      shell: true,
      cwd,
      env,
      windowsHide: true,
    });

    const stdioClosed = whenStdioClosed(cp);

    // Forward stdout/stderr to parent process
    cp.stdout.pipe(process.stdout);
    cp.stderr.pipe(process.stderr);

    cp.on('error', (error) => {
      rej(error);
    });

    cp.on('exit', async (code) => {
      // The last stdout and stderr chunks can still be unread at 'exit'.
      await stdioClosed;
      if (code === 0) {
        res();
      } else {
        rej(new Error(`Command "${command}" exited with non-zero status code`));
      }
    });

    const exitHandler = (signal: NodeJS.Signals) => {
      // An exited child's pid is free for reuse, and its exit code decides
      // the result, also when the kill is what made it exit.
      if (cp && cp.pid && !cp.killed && !hasExited(cp)) {
        killProcessTreeGraceful(cp.pid, signal).finally(() => {
          if (!hasExited(cp)) {
            res();
          }
        });
      }
    };

    process.on('SIGINT', () => exitHandler('SIGINT'));
    process.on('SIGTERM', () => exitHandler('SIGTERM'));
    process.on('SIGHUP', () => exitHandler('SIGHUP'));
  });
}

async function ptyProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv
) {
  const terminal = createPseudoTerminal();
  await terminal.init();

  return new Promise<void>((res, rej) => {
    let cp = terminal.runCommand(command, { cwd, jsEnv: env });
    cp.onExit((code) => {
      if (code === 0) {
        res();
      } else if (code >= 128) {
        process.exit(code);
      } else {
        rej();
      }
    });
  });
}
