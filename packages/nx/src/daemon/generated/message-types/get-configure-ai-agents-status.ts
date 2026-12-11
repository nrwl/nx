// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_CONFIGURE_AI_AGENTS_STATUS = 'GET_CONFIGURE_AI_AGENTS_STATUS' as const;

export type GetConfigureAiAgentsStatusRequest = DaemonRequestOf<typeof GET_CONFIGURE_AI_AGENTS_STATUS>;

export type GetConfigureAiAgentsStatusResponse = DaemonResponseOf<typeof GET_CONFIGURE_AI_AGENTS_STATUS>;

export function isGetConfigureAiAgentsStatusRequest(message: unknown): message is GetConfigureAiAgentsStatusRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_CONFIGURE_AI_AGENTS_STATUS
  );
}
