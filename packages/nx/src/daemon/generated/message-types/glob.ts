// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GLOB = 'GLOB' as const;

export type GlobRequest = DaemonRequestOf<typeof GLOB>;

export type GlobResponse = DaemonResponseOf<typeof GLOB>;

export function isGlobRequest(message: unknown): message is GlobRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GLOB
  );
}
