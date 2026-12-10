// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const REGISTER_FILE_WATCHER = 'REGISTER_FILE_WATCHER' as const;

export type RegisterFileWatcherRequest = DaemonRequestOf<typeof REGISTER_FILE_WATCHER>;

export type RegisterFileWatcherResponse = DaemonResponseOf<typeof REGISTER_FILE_WATCHER>;

export function isRegisterFileWatcherRequest(message: unknown): message is RegisterFileWatcherRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === REGISTER_FILE_WATCHER
  );
}
