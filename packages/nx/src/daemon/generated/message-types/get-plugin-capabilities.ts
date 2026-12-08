// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_PLUGIN_CAPABILITIES = 'GET_PLUGIN_CAPABILITIES' as const;

export type GetPluginCapabilitiesRequest = DaemonRequestOf<typeof GET_PLUGIN_CAPABILITIES>;

export type GetPluginCapabilitiesResponse = DaemonResponseOf<typeof GET_PLUGIN_CAPABILITIES>;

export function isGetPluginCapabilitiesRequest(message: unknown): message is GetPluginCapabilitiesRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_PLUGIN_CAPABILITIES
  );
}
