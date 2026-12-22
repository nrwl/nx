const toForwardSlashes = (arg) =>
  typeof arg === 'string' && /^([a-z]:)?\\/i.test(arg)
    ? arg.replaceAll('\\', '/')
    : arg;

/**
 * Rust built for WASI splits paths on `/` alone, so `C:\a\b` has no parent
 * there. Rewrites the absolute paths passed to every function and constructor.
 */
exports.acceptWindowsPaths = (binding) => {
  for (const [name, value] of Object.entries(binding)) {
    if (typeof value === 'function') {
      binding[name] = new Proxy(value, {
        apply: (fn, self, args) =>
          Reflect.apply(fn, self, args.map(toForwardSlashes)),
        construct: (cls, args) =>
          Reflect.construct(cls, args.map(toForwardSlashes)),
      });
    }
  }
};
