// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
