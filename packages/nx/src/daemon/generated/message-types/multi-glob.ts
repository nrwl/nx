// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const MULTI_GLOB = 'MULTI_GLOB' as const;

export type MultiGlobRequest = DaemonRequestOf<typeof MULTI_GLOB>;

export type MultiGlobResponse = DaemonResponseOf<typeof MULTI_GLOB>;

export function isMultiGlobRequest(message: unknown): message is MultiGlobRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === MULTI_GLOB
  );
}
