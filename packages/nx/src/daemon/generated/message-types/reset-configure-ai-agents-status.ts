// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type { DaemonRequestOf } from '../daemon-messages';

export type { ResetConfigureAiAgentsStatusResponse } from '../daemon-messages';

export const RESET_CONFIGURE_AI_AGENTS_STATUS = 'RESET_CONFIGURE_AI_AGENTS_STATUS' as const;

export type ResetConfigureAiAgentsStatusRequest = DaemonRequestOf<typeof RESET_CONFIGURE_AI_AGENTS_STATUS>;

export function isResetConfigureAiAgentsStatusRequest(message: unknown): message is ResetConfigureAiAgentsStatusRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === RESET_CONFIGURE_AI_AGENTS_STATUS
  );
}
