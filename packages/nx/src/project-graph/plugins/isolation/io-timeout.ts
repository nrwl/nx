/**
 * Calls `onTimeout` unless cleared within `timeoutMs`. Node runs due timers
 * before it reads sockets, so after a long synchronous import this reads them
 * once more first: what it waits for may have arrived during the import.
 */
export function setIoTimeout(
  timeoutMs: number,
  onTimeout: () => void
): { clear: () => void } {
  let cleared = false;
  const timeout = setTimeout(() => {
    setImmediate(() => {
      if (!cleared) onTimeout();
    });
  }, timeoutMs).unref();
  return {
    clear: () => {
      cleared = true;
      clearTimeout(timeout);
    },
  };
}
