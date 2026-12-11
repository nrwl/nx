// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const PROCESS_IN_BACKGROUND = 'PROCESS_IN_BACKGROUND' as const;

export type ProcessInBackgroundRequest = DaemonRequestOf<typeof PROCESS_IN_BACKGROUND>;

export type ProcessInBackgroundResponse = DaemonResponseOf<typeof PROCESS_IN_BACKGROUND>;

export function isProcessInBackgroundRequest(message: unknown): message is ProcessInBackgroundRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === PROCESS_IN_BACKGROUND
  );
}
