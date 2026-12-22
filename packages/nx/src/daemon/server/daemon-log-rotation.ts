import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  truncateSync,
  writeFileSync,
} from 'fs';
import { DAEMON_OUTPUT_LOG_FILE } from '../tmp-dir';

export const MAX_DAEMON_LOG_SIZE = 10 * 1024 * 1024;
export const DAEMON_LOG_CHECK_INTERVAL_MS = 10_000;

/**
 * Keeps `daemon.log` bounded for as long as this daemon runs. When the log
 * passes the limit, its tail moves to `daemon.log.old`.
 */
export function startDaemonLogRotation() {
  rotateDaemonLogIfTooLarge();
  setInterval(rotateDaemonLogIfTooLarge, DAEMON_LOG_CHECK_INTERVAL_MS).unref();
}

function rotateDaemonLogIfTooLarge() {
  try {
    const tail = readTailIfTooLarge();
    if (!tail) {
      return;
    }
    try {
      writeFileSync(`${DAEMON_OUTPUT_LOG_FILE}.old`, tail);
    } finally {
      // Truncated in place because running processes hold the file open for
      // append, and a rename would leave them writing to the renamed file.
      truncateSync(DAEMON_OUTPUT_LOG_FILE);
    }
  } catch {
    // A log that cannot be rotated must not take the daemon down.
  }
}

function readTailIfTooLarge(): Buffer | null {
  const fd = openSync(DAEMON_OUTPUT_LOG_FILE, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size <= MAX_DAEMON_LOG_SIZE) {
      return null;
    }
    const tail = Buffer.alloc(MAX_DAEMON_LOG_SIZE);
    const bytesRead = readSync(
      fd,
      tail,
      0,
      tail.length,
      size - MAX_DAEMON_LOG_SIZE
    );
    return tail.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}
