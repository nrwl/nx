// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
