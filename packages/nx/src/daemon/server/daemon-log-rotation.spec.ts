import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const paths = vi.hoisted(() => ({ log: '' }));
vi.mock('../tmp-dir', () => ({
  get DAEMON_OUTPUT_LOG_FILE() {
    return paths.log;
  },
}));

import {
  DAEMON_LOG_CHECK_INTERVAL_MS,
  MAX_DAEMON_LOG_SIZE,
  startDaemonLogRotation,
} from './daemon-log-rotation';

describe('daemon log rotation', () => {
  let dir: string;
  let oldLog: string;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'nx-daemon-log-'));
    paths.log = join(dir, 'daemon.log');
    oldLog = `${paths.log}.old`;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should leave a log at the limit alone', () => {
    writeFileSync(paths.log, Buffer.alloc(MAX_DAEMON_LOG_SIZE, 'x'));

    startDaemonLogRotation();

    expect(statSync(paths.log).size).toBe(MAX_DAEMON_LOG_SIZE);
    expect(existsSync(oldLog)).toBe(false);
  });

  it('should move the tail of an oversized log aside on start', () => {
    writeFileSync(paths.log, Buffer.alloc(MAX_DAEMON_LOG_SIZE * 2, 'x'));
    appendFileSync(paths.log, 'last line\n');
    writeFileSync(oldLog, 'from an earlier rotation');

    startDaemonLogRotation();

    expect(statSync(paths.log).size).toBe(0);
    expect(statSync(oldLog).size).toBe(MAX_DAEMON_LOG_SIZE);
    expect(readFileSync(oldLog, 'utf-8').endsWith('xlast line\n')).toBe(true);
  });

  it('should rotate while a writer holds the log open', () => {
    const fd = openSync(paths.log, 'a');
    try {
      startDaemonLogRotation();
      writeSync(fd, Buffer.alloc(MAX_DAEMON_LOG_SIZE + 1, 'x'));

      vi.advanceTimersByTime(DAEMON_LOG_CHECK_INTERVAL_MS);
      writeSync(fd, 'after rotation\n');

      expect(readFileSync(paths.log, 'utf-8')).toBe('after rotation\n');
      expect(statSync(oldLog).size).toBe(MAX_DAEMON_LOG_SIZE);
    } finally {
      closeSync(fd);
    }
  });

  it('should still empty the log when the old log cannot be written', () => {
    writeFileSync(paths.log, Buffer.alloc(MAX_DAEMON_LOG_SIZE + 1, 'x'));
    mkdirSync(oldLog);

    startDaemonLogRotation();

    expect(statSync(paths.log).size).toBe(0);
  });

  it('should not throw when there is no log', () => {
    expect(() => startDaemonLogRotation()).not.toThrow();
  });
});
