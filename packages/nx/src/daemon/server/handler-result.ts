import type {
  DaemonRequestType,
  DaemonResponseOf,
} from '../message-types/messages';

declare const serializedJson: unique symbol;

/**
 * JSON text serialized from a `T`. `handleResult` sends it as is to a JSON or
 * v8 client and re-encodes it for a MessagePack one.
 */
export type Serialized<T> = string & { readonly [serializedJson]: T };

export function serialized<T>(value: T): Serialized<T> {
  return JSON.stringify(value) as Serialized<T>;
}

declare const encodedReply: unique symbol;

/**
 * A `T` already encoded in the requesting client's format; `handleResult`
 * sends it as is.
 */
export type Encoded<T> = Buffer & { readonly [encodedReply]: T };

/** The reply to a request that returns nothing. */
export const EMPTY_RESPONSE = '{}' as Serialized<void>;

/**
 * A string response must be `Serialized`, since a plain string would go out
 * unquoted.
 */
export type HandlerResult<T = unknown> = {
  description: string;
  error?: any;
  response?: Exclude<T, string> | Serialized<T> | Encoded<T>;
};

/** The result a handler for request type `K` must produce. */
export type RequestResult<K extends DaemonRequestType> = HandlerResult<
  DaemonResponseOf<K>
>;
