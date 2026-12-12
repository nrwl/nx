import { ExecSyncOptions, execSync } from 'child_process';
import { tmpProjPath } from './paths';
import {
  detectPackageManager,
  getPackageManagerCommand,
} from '@nx/devkit/workspace';
import { fileExists } from './utils';

function isExecSyncError(
  e: unknown
): e is Error & { stdout: Buffer | string; stderr: Buffer | string } {
  return typeof e === 'object' && e !== null && 'stdout' in e && 'stderr' in e;
}

/**
 * Run a nx command inside the e2e directory
 * @param command
 * @param opts
 *
 * @see tmpProjPath
 */
export function runNxCommand(
  command?: string,
  opts: { silenceError?: boolean; env?: NodeJS.ProcessEnv; cwd?: string } = {
    silenceError: false,
  }
): string {
  function _runNxCommand() {
    const cwd = opts.cwd ?? tmpProjPath();
    const execSyncOptions: ExecSyncOptions = {
      cwd,
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    };
    if (fileExists(tmpProjPath('package.json'))) {
      const pmc = getPackageManagerCommand(detectPackageManager(cwd));
      return execSync(`${pmc.exec} nx ${command}`, execSyncOptions);
    } else if (process.platform === 'win32') {
      return execSync(`./nx.bat %${command}`, execSyncOptions);
    } else {
      return execSync(`./nx %${command}`, execSyncOptions);
    }
  }

  try {
    return _runNxCommand()
      .toString()
      .replace(
        /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g,
        ''
      );
  } catch (e) {
    if (!isExecSyncError(e)) {
      throw e;
    }
    if (opts.silenceError) {
      return e.stdout.toString();
    } else {
      console.log(e.stdout.toString(), e.stderr.toString());
      throw e;
    }
  }
}

export function runCommand(
  command: string,
  opts: { env?: NodeJS.ProcessEnv; cwd?: string }
): string {
  try {
    return execSync(command, {
      cwd: opts.cwd ?? tmpProjPath(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...opts?.env },
      windowsHide: true,
    }).toString();
  } catch (e) {
    if (!isExecSyncError(e)) {
      throw e;
    }
    return e.stdout.toString() + e.stderr.toString();
  }
}
