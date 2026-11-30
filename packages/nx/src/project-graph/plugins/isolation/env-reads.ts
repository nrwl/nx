/** The environment variables a traced plugin read, or `all` when it enumerated them. */
export interface EnvReads {
  names: string[];
  all: boolean;
}

// The tracer's own variables. They differ per worker and shape no result.
const TRACER_VARS = new Set([
  'FSTRACE_OUT',
  'FSTRACE_SIP_DIR',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
]);

export class EnvReadRecorder {
  private readonly names = new Set<string>();
  private all = false;

  note(key: string | symbol): void {
    if (typeof key === 'string' && !TRACER_VARS.has(key)) {
      this.names.add(key);
    }
  }

  noteAll(): void {
    this.all = true;
  }

  stop(): EnvReads {
    active.delete(this);
    return { names: [...this.names], all: this.all };
  }
}

const active = new Set<EnvReadRecorder>();
let installed = false;

/**
 * Records `process.env` reads until `stop()`. Spawning a child without an
 * explicit env enumerates `process.env`, so a call whose children read the
 * environment natively is recorded as reading all of it.
 */
export function recordEnvReads(): EnvReadRecorder {
  if (!installed) {
    installed = true;
    process.env = observe(process.env);
  }
  const recorder = new EnvReadRecorder();
  active.add(recorder);
  return recorder;
}

function observe(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const note = (key: string | symbol) => {
    for (const recorder of active) recorder.note(key);
  };
  return new Proxy(env, {
    get(target, key) {
      note(key);
      return Reflect.get(target, key);
    },
    has(target, key) {
      note(key);
      return Reflect.has(target, key);
    },
    getOwnPropertyDescriptor(target, key) {
      note(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys(target) {
      for (const recorder of active) recorder.noteAll();
      return Reflect.ownKeys(target);
    },
    set(target, key, value) {
      return Reflect.set(target, key, value);
    },
  });
}
