'use strict';
// Temporary CI probe, never merge. setup.ts loads it through NODE_OPTIONS into
// every Node process a release suite starts with its env, and prints the records
// after each test file. It must never change a process's behavior or output, and
// records hold only numbers, file and directory names, known command words and
// nx's own measure names.
const fs = require('fs');
const { basename } = require('path');
const { performance, PerformanceObserver } = require('perf_hooks');

const MAX_RECORDS = 400;
const MIN_MEASURE_MS = 10;
// Recorded in place of a process's first argument only when it is one of these.
const KNOWN_COMMANDS = new Set([
  'add',
  'affected',
  'daemon',
  'dlx',
  'exec',
  'g',
  'generate',
  'graph',
  'i',
  'install',
  'publish',
  'release',
  'reset',
  'run',
  'run-many',
  'show',
  'sync',
  'view',
  'x',
]);
// Measure names come from the code that creates them, so only nx's own
// processes report them. nx builds them from plugin, message and target names.
const NX_SCRIPT = /[\\/]nx[\\/](dist[\\/])?(bin|src)[\\/]/;
// A URL or unusual characters in a measure name could carry a credential.
const MEASURE_NAME = /^[\w @./:,()+-]{1,1000}$/;
const EVAL_FLAG = /^(-[a-z]*[ep]|--eval|--print)(=|$)/;

try {
  const file = process.env.NX_E2E_FIRST_COMMAND_PROBE_FILE;
  if (file) {
    install(file);
  }
} catch {}

// `node -e <code> <arg>` puts <arg> where the script path would be, and npm
// links bins, which Node keeps unresolved in argv[1].
function scriptPath() {
  if (process.execArgv.some((arg) => EVAL_FLAG.test(arg))) {
    return undefined;
  }
  const argv1 = process.argv[1];
  if (typeof argv1 !== 'string' || argv1 === '') {
    return undefined;
  }
  try {
    return fs.realpathSync(argv1);
  } catch {
    return undefined;
  }
}

function install(file) {
  const appendFileSync = fs.appendFileSync;
  const origin = performance.timeOrigin;
  const script = scriptPath();
  let records = 0;
  const write = (event, getData, uncapped = false) => {
    if (!uncapped && records++ >= MAX_RECORDS) return;
    try {
      appendFileSync(
        file,
        JSON.stringify({
          pid: process.pid,
          event,
          at: Date.now(),
          ...getData(),
        }) + '\n'
      );
    } catch {}
  };

  write('start', () => {
    let cwd;
    try {
      cwd = basename(process.cwd());
    } catch {}
    const command = process.argv[2];
    return {
      ppid: process.ppid,
      start: origin,
      cwd,
      script: script ? basename(script) : undefined,
      command: KNOWN_COMMANDS.has(command) ? command : undefined,
    };
  });

  let observer;
  const writeMeasures = (entries) => {
    for (const entry of entries) {
      if (entry.duration >= MIN_MEASURE_MS) {
        const name = entry.name;
        write('measure', () => ({
          name:
            typeof name === 'string' &&
            MEASURE_NAME.test(name) &&
            !name.includes('://')
              ? name
              : '<other>',
          start: origin + entry.startTime,
          ms: entry.duration,
        }));
      }
    }
  };
  if (script && NX_SCRIPT.test(script)) {
    try {
      observer = new PerformanceObserver((list) => {
        try {
          writeMeasures(list.getEntries());
        } catch {}
      });
      observer.observe({ entryTypes: ['measure'] });
    } catch {}
  }

  // packages/nx/src/native/index.js copies the binding into the shared native
  // cache with copyFileSync, read from fs when that module loads.
  const copyFileSync = fs.copyFileSync;
  fs.copyFileSync = function (src, dest, ...rest) {
    const t = performance.now();
    let ok = false;
    try {
      const result = copyFileSync.call(this, src, dest, ...rest);
      ok = true;
      return result;
    } finally {
      if (typeof src === 'string' && src.endsWith('.node')) {
        write('copy', () => ({
          src: basename(src),
          dest: typeof dest === 'string' ? basename(dest) : undefined,
          ok,
          ms: performance.now() - t,
        }));
      }
    }
  };

  const dlopen = process.dlopen;
  process.dlopen = function (module, filename, ...rest) {
    const t = performance.now();
    let ok = false;
    try {
      const result = dlopen.call(this, module, filename, ...rest);
      ok = true;
      return result;
    } finally {
      write('dlopen', () => ({
        file: typeof filename === 'string' ? basename(filename) : undefined,
        ok,
        ms: performance.now() - t,
      }));
    }
  };

  // `nx release` ends with process.exit, which drops observer callbacks still
  // queued. CPU time and file reads separate work from waiting on the agent.
  const onExit = (code) => {
    try {
      writeMeasures(observer?.takeRecords() ?? []);
    } catch {}
    write(
      'exit',
      () => {
        const cpu = process.cpuUsage();
        const usage = process.resourceUsage();
        return {
          code,
          userMs: cpu.user / 1000,
          systemMs: cpu.system / 1000,
          fsRead: usage.fsRead,
          fsWrite: usage.fsWrite,
          voluntarySwitches: usage.voluntaryContextSwitches,
          involuntarySwitches: usage.involuntaryContextSwitches,
          maxRssKb: usage.maxRSS,
        };
      },
      true
    );
  };
  // An 'exit' listener would count toward the process's listener limit, whose
  // warning goes to stderr.
  const emit = process.emit;
  process.emit = function (event, code) {
    if (event === 'exit' && this === process) {
      try {
        onExit(typeof code === 'number' ? code : undefined);
      } catch {}
    }
    return emit.apply(this, arguments);
  };
}
