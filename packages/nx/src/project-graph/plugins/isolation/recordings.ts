import { finishRecordings, hurryRecordings } from '../../../native';

const recordings = new Set<Promise<void>>();

/** Keeps `recording`, which must not reject, until it is done. */
export function trackRecording(recording: Promise<void>): Promise<void> {
  recordings.add(recording);
  return recording.finally(() => recordings.delete(recording));
}

let awaited = 0;

/** `recording`, without the time given to others to be recorded with it. */
export async function soon(recording: Promise<unknown>): Promise<void> {
  if (awaited++ === 0) hurryRecordings(true);
  try {
    await recording;
  } finally {
    if (--awaited === 0) hurryRecordings(false);
  }
}

let exitWaits = false;
let handedOver = 0;
let onHandOver = () => {};

/** Has a process that exits wait for the results that no longer need this thread. */
export function finishRecordingsOnExit(): void {
  if (exitWaits) return;
  exitWaits = true;
  // First, because another listener closes the database.
  process.prependOnceListener('exit', () => finishRecordings());
}

/**
 * Notes that `stored` finishes without this thread. A process that exits first
 * waits for it.
 */
export async function handOver<T>(stored: Promise<T>): Promise<T> {
  finishRecordingsOnExit();
  handedOver++;
  onHandOver();
  try {
    return await stored;
  } finally {
    handedOver--;
  }
}

/**
 * Settles once no plugin result being stored needs this thread. A process that
 * exits before then loses them.
 */
export async function recordingsHandedOver(): Promise<void> {
  if (recordings.size === 0) return;
  let settled = false;
  const settling = soon(Promise.all(recordings)).then(() => {
    settled = true;
  });
  while (!settled && handedOver < recordings.size) {
    const next = new Promise<void>((resolve) => (onHandOver = resolve));
    await Promise.race([next, settling]);
  }
}
