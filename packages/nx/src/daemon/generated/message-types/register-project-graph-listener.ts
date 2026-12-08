// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const REGISTER_PROJECT_GRAPH_LISTENER = 'REGISTER_PROJECT_GRAPH_LISTENER' as const;

export type RegisterProjectGraphListenerRequest = DaemonRequestOf<typeof REGISTER_PROJECT_GRAPH_LISTENER>;

export type RegisterProjectGraphListenerResponse = DaemonResponseOf<typeof REGISTER_PROJECT_GRAPH_LISTENER>;

export function isRegisterProjectGraphListenerRequest(message: unknown): message is RegisterProjectGraphListenerRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === REGISTER_PROJECT_GRAPH_LISTENER
  );
}
