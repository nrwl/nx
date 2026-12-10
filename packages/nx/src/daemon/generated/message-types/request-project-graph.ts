// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const REQUEST_PROJECT_GRAPH = 'REQUEST_PROJECT_GRAPH' as const;

export type RequestProjectGraphRequest = DaemonRequestOf<typeof REQUEST_PROJECT_GRAPH>;

export type RequestProjectGraphResponse = DaemonResponseOf<typeof REQUEST_PROJECT_GRAPH>;

export function isRequestProjectGraphRequest(message: unknown): message is RequestProjectGraphRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === REQUEST_PROJECT_GRAPH
  );
}
