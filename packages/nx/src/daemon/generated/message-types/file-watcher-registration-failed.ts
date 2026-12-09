// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type { DaemonPushOf } from '../daemon-messages';

export const FILE_WATCHER_REGISTRATION_FAILED = 'FILE_WATCHER_REGISTRATION_FAILED' as const;

export type FileWatcherRegistrationFailedMessage = DaemonPushOf<typeof FILE_WATCHER_REGISTRATION_FAILED>;

export function isFileWatcherRegistrationFailedMessage(message: unknown): message is FileWatcherRegistrationFailedMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === FILE_WATCHER_REGISTRATION_FAILED
  );
}
