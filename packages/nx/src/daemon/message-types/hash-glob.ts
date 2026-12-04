import type { DaemonRequest } from './generated/daemon-messages';

export const HASH_GLOB = 'HASH_GLOB' as const;

export type HandleHashGlobMessage = Extract<
  DaemonRequest,
  { type: typeof HASH_GLOB }
>;

export function isHandleHashGlobMessage(
  message: unknown
): message is HandleHashGlobMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === HASH_GLOB
  );
}

export const HASH_MULTI_GLOB = 'HASH_MULTI_GLOB' as const;

export type HandleHashMultiGlobMessage = Extract<
  DaemonRequest,
  { type: typeof HASH_MULTI_GLOB }
>;

export function isHandleHashMultiGlobMessage(
  message: unknown
): message is HandleHashMultiGlobMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === HASH_MULTI_GLOB
  );
}
