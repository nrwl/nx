export function isIsolationEnabled() {
  return process.env.NX_ISOLATE_PLUGINS !== 'false';
}
