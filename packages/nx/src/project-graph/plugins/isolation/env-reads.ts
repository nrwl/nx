import { ANALYTICS_INPUTS_ENV } from '../../../analytics/analytics-inputs';
import { REPO_KEY_ENV } from '../../../utils/workspace-id';

/** The environment variables a traced plugin read, or `all` when it enumerated them. */
export interface EnvReads {
  names: string[];
  all: boolean;
}

// Set by the host, so a plugin's result never depends on them. The package
// manager the host passes is recorded, because its version can shape a result.
const TRACER_VARS = new Set([
  'FSTRACE_OUT',
  'FSTRACE_SIP_DIR',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  ANALYTICS_INPUTS_ENV,
  REPO_KEY_ENV,
  'NX_ANALYTICS_SESSION_ID',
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
 * Records `process.env` reads until `stop()`. Enumerating `process.env` counts
 * as reading all of it. Reads by child processes are not seen here; the tracer
 * reports the children instead. `process.env` becomes a Proxy, which only a
 * Proxy can record reads of missing variables through, so a plugin that passes
 * it to `structuredClone` or `postMessage` as is fails.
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
