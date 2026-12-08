// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type { DaemonRequestOf } from '../daemon-messages';

export type { SetNxConsolePreferenceAndInstallResponse } from '../daemon-messages';

export const SET_NX_CONSOLE_PREFERENCE_AND_INSTALL = 'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL' as const;

export type SetNxConsolePreferenceAndInstallRequest = DaemonRequestOf<typeof SET_NX_CONSOLE_PREFERENCE_AND_INSTALL>;

export function isSetNxConsolePreferenceAndInstallRequest(message: unknown): message is SetNxConsolePreferenceAndInstallRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === SET_NX_CONSOLE_PREFERENCE_AND_INSTALL
  );
}
