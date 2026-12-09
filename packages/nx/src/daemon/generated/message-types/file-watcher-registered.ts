// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
