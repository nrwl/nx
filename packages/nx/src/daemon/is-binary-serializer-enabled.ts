import { nativeExperimentEnabled } from '../utils/native-experiment';

export type BinaryFormat = 'v8' | 'msgpack';
export type SerializationFormat = 'json' | BinaryFormat;

/**
 * Off by default; set `NX_USE_BINARY_SERIALIZER=true` to prefer the binary
 * format over JSON. Governs every Nx socket channel: the daemon client and
 * server, plugin workers, and pseudo-IPC.
 */
export function isBinarySerializerEnabled(): boolean {
  return process.env.NX_USE_BINARY_SERIALIZER === 'true';
}

/**
 * MessagePack under `NX_NATIVE_EXPERIMENT`, which Rust peers can read; v8
 * otherwise.
 */
export function binaryFormat(): BinaryFormat {
  return nativeExperimentEnabled() ? 'msgpack' : 'v8';
}
