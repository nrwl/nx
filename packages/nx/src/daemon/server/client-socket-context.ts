import type { Socket } from 'net';
import { ProgressTopic } from '../../utils/progress-topics';
import { isOnDaemon } from '../is-on-daemon';
import { serverLogger } from '../logger';
import type { EmitLogLevel } from '../generated/daemon-messages';
import {
  EMIT_LOG,
  type EmitLogMessage,
} from '../generated/message-types/emit-log';
import { UPDATE_PROGRESS_MESSAGE } from '../generated/message-types/update-progress-message';
import {
  binaryFormat,
  isBinarySerializerEnabled,
  type SerializationFormat,
} from '../is-binary-serializer-enabled';
import { serializeWithFallback } from '../socket-utils';
import { writeMessage } from '../../utils/consume-messages-from-socket';

const topicSubscribers = new Map<ProgressTopic, Set<Socket>>();

export function subscribeClientToTopic(
  socket: Socket,
  topic: ProgressTopic
): void {
  let subscribers = getTopicSubscribers(topic);
  if (!subscribers) {
    subscribers = new Set();
    topicSubscribers.set(topic, subscribers);
  }
  subscribers.add(socket);
}

export function unsubscribeClientFromTopic(
  socket: Socket,
  topic: ProgressTopic
): void {
  const subscribers = getTopicSubscribers(topic);
  if (!subscribers) return;
  subscribers.delete(socket);
}

export function getTopicSubscribers(topic: ProgressTopic): Set<Socket> {
  const subscribers = topicSubscribers.get(topic);
  if (!subscribers) {
    const set = new Set<Socket>();
    topicSubscribers.set(topic, set);
    return set;
  }
  return subscribers;
}

const clientFormats = new WeakMap<Socket, SerializationFormat>();

/**
 * Pushes to a client use the format it last wrote in, so a client that only
 * reads JSON, such as the native daemon client, can read them.
 */
export function recordClientFormat(
  socket: Socket,
  format: SerializationFormat
) {
  clientFormats.set(socket, format);
}

export function clientFormat(socket: Socket): SerializationFormat {
  return (
    clientFormats.get(socket) ??
    (isBinarySerializerEnabled() ? binaryFormat() : 'json')
  );
}

export function assertOnDaemon(helperName: string) {
  if (!isOnDaemon()) {
    throw new Error(
      `${helperName} can only be called from the Nx daemon process.`
    );
  }
}

/**
 * Writes a streaming message over the given socket in the client's format,
 * length-prefixed like any other message.
 * Errors are logged to the daemon's stdout (redirected to the daemon
 * log) rather than propagated — a disconnected client shouldn't tear
 * down the current request handler or other subscribers.
 */
export function writeStreamingMessage(
  socket: Socket,
  payload: unknown,
  description: string
) {
  try {
    serverLogger.log('Streaming message to client:', description);
    writeMessage(
      socket,
      serializeWithFallback(payload, clientFormat(socket)),
      (err) => {
        if (err) {
          console.log(
            `Streaming message write error (client likely disconnected): ${err.message}`
          );
        }
      }
    );
  } catch (e) {
    console.log(
      `Failed to send streaming message to client: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
}

/**
 * Broadcasts a progress message to every client currently subscribed to
 * the given topic. No-op when there are no subscribers.
 *
 * Must only be invoked from inside the Nx daemon process.
 */
export function sendProgressMessageToTopic(
  topic: ProgressTopic,
  message: string
): void {
  assertOnDaemon('sendProgressMessageToTopic');
  const subscribers = getTopicSubscribers(topic);
  if (!subscribers?.size) return;
  const payload = { type: UPDATE_PROGRESS_MESSAGE, message };
  for (const socket of subscribers) {
    writeStreamingMessage(
      socket,
      payload,
      'progress update for topic ' + topic
    );
  }
}

export function sendEmitLogMessageToTopic(
  topic: ProgressTopic,
  message: string,
  level: EmitLogLevel
): void {
  assertOnDaemon('sendEmitLogMessageToTopic');
  const subscribers = getTopicSubscribers(topic);
  if (!subscribers?.size) return;
  const payload: EmitLogMessage = { type: EMIT_LOG, message, level };
  for (const socket of subscribers) {
    writeStreamingMessage(socket, payload, 'emit log message to ' + topic);
  }
}

/**
 * Sends a log line to one specific client socket, so it surfaces in that
 * client's terminal instead of being lost to the daemon log file.
 *
 * Use this instead of a {@link ProgressTopic} broadcast when the daemon
 * already knows exactly which client the message is about — a topic would fan
 * the message out to every other subscribed client as well.
 *
 * Must only be invoked from inside the Nx daemon process.
 */
export function sendEmitLogMessageToSocket(
  socket: Socket,
  message: string,
  level: EmitLogLevel
): void {
  assertOnDaemon('sendEmitLogMessageToSocket');
  const payload: EmitLogMessage = { type: EMIT_LOG, message, level };
  writeStreamingMessage(socket, payload, 'emit log message to socket');
}
