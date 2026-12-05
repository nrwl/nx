import type { DaemonRequest } from './generated/daemon-messages';

export type {
  AgentStatusInfo,
  ConfigureAiAgentsStatusResponse,
} from './generated/daemon-messages';

export const GET_CONFIGURE_AI_AGENTS_STATUS =
  'GET_CONFIGURE_AI_AGENTS_STATUS' as const;

export type HandleGetConfigureAiAgentsStatusMessage = Extract<
  DaemonRequest,
  { type: typeof GET_CONFIGURE_AI_AGENTS_STATUS }
>;

export function isHandleGetConfigureAiAgentsStatusMessage(
  message: unknown
): message is HandleGetConfigureAiAgentsStatusMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GET_CONFIGURE_AI_AGENTS_STATUS
  );
}

export const RESET_CONFIGURE_AI_AGENTS_STATUS =
  'RESET_CONFIGURE_AI_AGENTS_STATUS' as const;

export type HandleResetConfigureAiAgentsStatusMessage = Extract<
  DaemonRequest,
  { type: typeof RESET_CONFIGURE_AI_AGENTS_STATUS }
>;

export function isHandleResetConfigureAiAgentsStatusMessage(
  message: unknown
): message is HandleResetConfigureAiAgentsStatusMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === RESET_CONFIGURE_AI_AGENTS_STATUS
  );
}
