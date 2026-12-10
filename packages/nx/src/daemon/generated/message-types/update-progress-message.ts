// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type { DaemonPushOf } from '../daemon-messages';

export const UPDATE_PROGRESS_MESSAGE = 'UPDATE_PROGRESS_MESSAGE' as const;

export type UpdateProgressMessage = DaemonPushOf<typeof UPDATE_PROGRESS_MESSAGE>;

export function isUpdateProgressMessage(message: unknown): message is UpdateProgressMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === UPDATE_PROGRESS_MESSAGE
  );
}
