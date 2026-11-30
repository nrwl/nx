import { exec } from 'child_process';
import { createHash } from 'crypto';

/**
 * Set by the host for a traced plugin worker, so the worker starts no process
 * to read it. A started process marks the worker's calls as reading the whole
 * environment.
 */
export const MACHINE_ID_ENV = 'NX_MACHINE_ID';

let _cachedMachineId: string | null = null;

/**
 * Returns the platform-specific command to retrieve the machine GUID.
 */
function getMachineIdCommand(): string {
  switch (process.platform) {
    case 'darwin':
      return 'ioreg -rd1 -c IOPlatformExpertDevice';
    case 'win32': {
      const regPath =
        process.arch === 'ia32' &&
        process.env.hasOwnProperty('PROCESSOR_ARCHITEW6432')
          ? '%windir%\\sysnative\\cmd.exe /c %windir%\\System32'
          : '%windir%\\System32';
      return (
        `${regPath}\\REG.exe ` +
        'QUERY HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography ' +
        '/v MachineGuid'
      );
    }
    case 'linux':
      return '( cat /var/lib/dbus/machine-id /etc/machine-id 2> /dev/null || hostname ) | head -n 1 || :';
    case 'freebsd':
      return 'kenv -q smbios.system.uuid || sysctl -n kern.hostuuid';
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}

/**
 * Parses the raw command output into a clean machine GUID string.
 */
function parseCommandOutput(raw: string): string {
  switch (process.platform) {
    case 'darwin':
      return raw
        .split('IOPlatformUUID')[1]
        .split('\n')[0]
        .replace(/=|\s+|"/gi, '')
        .toLowerCase();
    case 'win32':
      return raw
        .toString()
        .split('REG_SZ')[1]
        .replace(/\r+|\n+|\s+/gi, '')
        .toLowerCase();
    case 'linux':
    case 'freebsd':
      return raw
        .toString()
        .replace(/\r+|\n+|\s+/gi, '')
        .toLowerCase();
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}

function hashId(guid: string): string {
  return createHash('sha256').update(guid).digest('hex');
}

/**
 * Retrieves the machine ID by executing a platform-specific command.
 * Uses windowsHide: true to prevent console windows from appearing
 * when called from detached processes (daemon, plugin workers).
 */
function machineId(): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(getMachineIdCommand(), { windowsHide: true }, (err, stdout) => {
      if (err) {
        return reject(
          new Error(`Error while obtaining machine id: ${err.stack}`)
        );
      }
      return resolve(hashId(parseCommandOutput(stdout.toString())));
    });
  });
}

/**
 * Get the current machine ID, with caching and error handling
 * @returns The machine ID or empty string if unable to retrieve
 */
export async function getCurrentMachineId(): Promise<string> {
  if (_cachedMachineId === null && process.env[MACHINE_ID_ENV] !== undefined) {
    _cachedMachineId = process.env[MACHINE_ID_ENV];
  }
  if (_cachedMachineId === null) {
    try {
      _cachedMachineId = await machineId();
    } catch (e) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.log(
          `Unable to get machineId. Error: ${e instanceof Error ? e.message : String(e)}`
        );
      }
      _cachedMachineId = '';
    }
  }
  return _cachedMachineId;
}
