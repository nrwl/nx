import type { DaemonRequest } from './generated/daemon-messages';

export type {
  NxConsoleStatusResponse,
  SetNxConsolePreferenceAndInstallResponse,
} from './generated/daemon-messages';

export const GET_NX_CONSOLE_STATUS = 'GET_NX_CONSOLE_STATUS' as const;

export type HandleGetNxConsoleStatusMessage = Extract<
  DaemonRequest,
  { type: typeof GET_NX_CONSOLE_STATUS }
>;

export const SET_NX_CONSOLE_PREFERENCE_AND_INSTALL =
  'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL' as const;

export type HandleSetNxConsolePreferenceAndInstallMessage = Extract<
  DaemonRequest,
  { type: typeof SET_NX_CONSOLE_PREFERENCE_AND_INSTALL }
>;

export function isHandleGetNxConsoleStatusMessage(
  message: unknown
): message is HandleGetNxConsoleStatusMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GET_NX_CONSOLE_STATUS
  );
}

export function isHandleSetNxConsolePreferenceAndInstallMessage(
  message: unknown
): message is HandleSetNxConsolePreferenceAndInstallMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === SET_NX_CONSOLE_PREFERENCE_AND_INSTALL
  );
}
