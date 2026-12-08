// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const FORCE_SHUTDOWN = 'FORCE_SHUTDOWN' as const;

export type ForceShutdownRequest = DaemonRequestOf<typeof FORCE_SHUTDOWN>;

export type ForceShutdownResponse = DaemonResponseOf<typeof FORCE_SHUTDOWN>;

export function isForceShutdownRequest(message: unknown): message is ForceShutdownRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === FORCE_SHUTDOWN
  );
}
