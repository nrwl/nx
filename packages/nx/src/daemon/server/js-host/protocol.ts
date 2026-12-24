import type { ChangeBatch, WatchEvent } from '../../../native-bindings';
import type { DaemonGraphRevision } from '../project-graph-incremental-recomputation';
import {
  decodeMessagePack,
  encodeMessagePack,
} from '../../../utils/message-pack';

/**
 * Frames between the Rust daemon and the JS host, inside the usual
 * `NX_MSG_<length>:` framing. Each payload starts with a kind byte and a
 * big-endian u32 connection id; the rest is the kind's body. Client bytes
 * travel as they are, so neither side re-encodes a client's message.
 *
 * Mirrored by `daemon/server/host_protocol.rs`.
 */
export const enum HostFrameKind {
  /** Daemon → host: one client message. Host → daemon: bytes for the client. */
  ClientData = 1,
  /** Daemon → host: the client disconnected. Host → daemon: close the client. */
  ClientEnd = 2,
  /** A MessagePack {@link DaemonToHost} or {@link HostToDaemon} message. */
  Control = 3,
}

export type DaemonToHost =
  | { type: 'CLIENT_ENV'; env: Record<string, string> }
  | { type: 'WORKSPACE_CHANGES'; batch: ChangeBatch }
  | { type: 'WATCH_EVENTS'; events: WatchEvent[] }
  | { type: 'WATCHER_ERROR'; message: string }
  | { type: 'SHUTDOWN'; reason: string }
  | { type: 'CALL'; id: number; method: string; args: unknown }
  | ({ type: 'GRAPH_REVISION' } & DaemonGraphRevision);

export type HostToDaemon =
  | { type: 'HOST_READY' }
  | { type: 'INVALIDATE_GRAPH' }
  | {
      type: 'SET_WORKER_ENV';
      env: Record<string, string>;
      spawnEnv: Record<string, string>;
    }
  | { type: 'REPLY'; id: number; value?: unknown; error?: string };

export interface HostFrame {
  kind: HostFrameKind;
  connection: number;
  body: Buffer;
}

const HEADER_LENGTH = 5;

export function encodeHostFrame(
  kind: HostFrameKind,
  connection: number,
  body: Buffer
): Buffer {
  const header = Buffer.allocUnsafe(HEADER_LENGTH);
  header[0] = kind;
  header.writeUInt32BE(connection, 1);
  return Buffer.concat([header, body]);
}

export function encodeControl(
  connection: number,
  message: DaemonToHost | HostToDaemon
): Buffer {
  return encodeHostFrame(
    HostFrameKind.Control,
    connection,
    encodeMessagePack(message)
  );
}

export function decodeHostFrame(payload: Buffer): HostFrame {
  if (payload.length < HEADER_LENGTH) {
    throw new Error(
      `A JS host frame needs ${HEADER_LENGTH} header bytes, got ${payload.length}`
    );
  }
  return {
    kind: payload[0],
    connection: payload.readUInt32BE(1),
    body: payload.subarray(HEADER_LENGTH),
  };
}

export function decodeControl<T extends DaemonToHost | HostToDaemon>(
  body: Buffer
): T {
  return decodeMessagePack(body) as T;
}
