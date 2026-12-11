// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GLOB_PLUGIN_FILES = 'GLOB_PLUGIN_FILES' as const;

export type GlobPluginFilesRequest = DaemonRequestOf<typeof GLOB_PLUGIN_FILES>;

export type GlobPluginFilesResponse = DaemonResponseOf<typeof GLOB_PLUGIN_FILES>;

export function isGlobPluginFilesRequest(message: unknown): message is GlobPluginFilesRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GLOB_PLUGIN_FILES
  );
}
