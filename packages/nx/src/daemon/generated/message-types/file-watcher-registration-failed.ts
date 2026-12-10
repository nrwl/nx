// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
