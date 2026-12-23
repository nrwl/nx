import { nativeExperimentEnabled } from '../native-bindings';
import { logger } from '../utils/logger';

export type BinaryFormat = 'v8' | 'msgpack';
export type SerializationFormat = 'json' | BinaryFormat;

let warnedAboutLegacyName = false;

/**
 * Off by default; set `NX_USE_BINARY_SERIALIZER=true` to prefer the binary
 * format over JSON. Governs every Nx socket channel: the daemon client and
 * server, plugin workers, and pseudo-IPC. `NX_USE_V8_SERIALIZER`, its former
 * name, still turns it on until Nx 25.
 */
export function isBinarySerializerEnabled(): boolean {
  if (process.env.NX_USE_BINARY_SERIALIZER === 'true') {
    return true;
  }
  // TODO(v25): remove the NX_USE_V8_SERIALIZER fallback and its warning.
  if (process.env.NX_USE_V8_SERIALIZER !== 'true') {
    return false;
  }
  if (!warnedAboutLegacyName) {
    warnedAboutLegacyName = true;
    logger.warn(
      'NX_USE_V8_SERIALIZER is deprecated and will be removed in Nx 25. Set NX_USE_BINARY_SERIALIZER=true instead.'
    );
  }
  return true;
}

/**
 * MessagePack under `NX_NATIVE_EXPERIMENT`, which Rust peers can read; v8
 * otherwise.
 */
export function binaryFormat(): BinaryFormat {
  return nativeExperimentEnabled() ? 'msgpack' : 'v8';
}
