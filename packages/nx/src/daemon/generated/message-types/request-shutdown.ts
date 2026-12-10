// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const REQUEST_SHUTDOWN = 'REQUEST_SHUTDOWN' as const;

export type RequestShutdownRequest = DaemonRequestOf<typeof REQUEST_SHUTDOWN>;

export type RequestShutdownResponse = DaemonResponseOf<typeof REQUEST_SHUTDOWN>;

export function isRequestShutdownRequest(message: unknown): message is RequestShutdownRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === REQUEST_SHUTDOWN
  );
}
