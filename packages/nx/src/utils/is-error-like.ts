export interface ErrorLike {
  message: string;
  name?: unknown;
  stack?: string;
  cause?: unknown;
}

// Some thrown values, such as SchemaError, carry a message without extending Error
export function isErrorLike(value: unknown): value is ErrorLike {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (!('message' in value) || typeof value.message !== 'string') {
    return false;
  }
  return (
    !('stack' in value) ||
    value.stack === undefined ||
    typeof value.stack === 'string'
  );
}
