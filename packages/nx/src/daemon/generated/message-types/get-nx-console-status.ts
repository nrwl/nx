// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_NX_CONSOLE_STATUS = 'GET_NX_CONSOLE_STATUS' as const;

export type GetNxConsoleStatusRequest = DaemonRequestOf<typeof GET_NX_CONSOLE_STATUS>;

export type GetNxConsoleStatusResponse = DaemonResponseOf<typeof GET_NX_CONSOLE_STATUS>;

export function isGetNxConsoleStatusRequest(message: unknown): message is GetNxConsoleStatusRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_NX_CONSOLE_STATUS
  );
}
