export const EXPAND_FILES_INPUT = 'EXPAND_FILES_INPUT' as const;

export type HandleExpandFilesInputMessage = {
  type: typeof EXPAND_FILES_INPUT;
  globs: string[];
  projectRoots: string[];
};

export function isHandleExpandFilesInputMessage(
  message: unknown
): message is HandleExpandFilesInputMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === EXPAND_FILES_INPUT
  );
}
