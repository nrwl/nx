import type { DaemonRequest } from './generated/daemon-messages';

export const GLOB = 'GLOB' as const;

export type HandleGlobMessage = Extract<DaemonRequest, { type: typeof GLOB }>;

export function isHandleGlobMessage(
  message: unknown
): message is HandleGlobMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GLOB
  );
}

export const GLOB_PLUGIN_FILES = 'GLOB_PLUGIN_FILES' as const;

export type HandleGlobPluginFilesMessage = Extract<
  DaemonRequest,
  { type: typeof GLOB_PLUGIN_FILES }
>;

export function isHandleGlobPluginFilesMessage(
  message: unknown
): message is HandleGlobPluginFilesMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GLOB_PLUGIN_FILES
  );
}

export const MULTI_GLOB = 'MULTI_GLOB' as const;

export type HandleMultiGlobMessage = Extract<
  DaemonRequest,
  { type: typeof MULTI_GLOB }
>;

export function isHandleMultiGlobMessage(
  message: unknown
): message is HandleMultiGlobMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === MULTI_GLOB
  );
}
