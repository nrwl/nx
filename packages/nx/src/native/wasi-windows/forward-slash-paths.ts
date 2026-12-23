type Fn = (...args: unknown[]) => unknown;

// The instance methods of the WASM binding that take an absolute path.
const METHODS_TAKING_PATHS: Record<string, string[]> = {
  TaskHasher: ['hashPlans', 'hashPlansFor', 'hashPlansUpfront'],
};

// `\\server\share` has to keep its backslashes for the host to find the share.
const toForwardSlashes = (arg: unknown) =>
  typeof arg === 'string'
    ? arg.replace(
        /^(\\\\[^\\]+\\[^\\]+|(?:[a-z]:)?(?=\\))(.*)$/is,
        (_, root, rest) => root + rest.replaceAll('\\', '/')
      )
    : arg;

function withForwardSlashes(fn: Fn): Fn {
  return function (this: unknown, ...args: unknown[]) {
    const converted = args.map(toForwardSlashes);
    return new.target
      ? Reflect.construct(fn, converted)
      : Reflect.apply(fn, this, converted);
  };
}

/**
 * Rust built for WASI splits paths on `/` alone, so `C:\a\b` has no parent
 * there. Rewrites absolute paths passed as arguments to functions, constructors,
 * static methods and `METHODS_TAKING_PATHS`, but not those inside an object or
 * array.
 */
export function acceptWindowsPaths(binding: Record<string, any>): void {
  for (const [name, value] of Object.entries(binding)) {
    if (typeof value !== 'function') {
      continue;
    }
    const wrapped: any = withForwardSlashes(value);
    wrapped.prototype = value.prototype;
    for (const key of Object.getOwnPropertyNames(value)) {
      if (typeof value[key] === 'function') {
        wrapped[key] = withForwardSlashes(value[key]);
      }
    }
    for (const method of METHODS_TAKING_PATHS[name] ?? []) {
      value.prototype[method] = withForwardSlashes(value.prototype[method]);
    }
    binding[name] = wrapped;
  }
}
