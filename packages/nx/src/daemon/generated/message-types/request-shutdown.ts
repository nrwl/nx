// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
