// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type { DaemonPushOf } from '../daemon-messages';

export const FILE_WATCHER_REGISTERED = 'FILE_WATCHER_REGISTERED' as const;

export type FileWatcherRegisteredMessage = DaemonPushOf<typeof FILE_WATCHER_REGISTERED>;

export function isFileWatcherRegisteredMessage(message: unknown): message is FileWatcherRegisteredMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === FILE_WATCHER_REGISTERED
  );
}
