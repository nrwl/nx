// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
