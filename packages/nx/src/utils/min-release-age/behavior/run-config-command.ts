import { exec } from 'child_process';

/**
 * Runs a package manager config command at `root` and resolves with its
 * stdout. The daemon reads the policy while it serves clients, so this must
 * not block the event loop the way `execSync` does.
 */
export function runConfigCommand(
  command: string,
  root: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(
      command,
      { cwd: root, encoding: 'utf-8', windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
  });
}
