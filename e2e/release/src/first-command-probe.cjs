'use strict';
// Temporary CI probe, never merge. setup.ts loads it through NODE_OPTIONS into
// every Node process a release suite starts with its env, and prints the records
// after each test file. It must not change a process's behavior or output. The
// one visible trace is a probe frame in the stack of an error thrown through
// process.emit, fs.copyFileSync or process.dlopen. Records hold only numbers,
// file and directory names, and words from the fixed sets below.
const fs = require('fs');
const os = require('os');
const { basename, dirname } = require('path');
const { performance } = require('perf_hooks');
const { types } = require('util');

// Taken before any other code runs, so a replaced clock can't throw in a wrapper.
const clock = performance.now.bind(performance);
const dateNow = Date.now;
// Taken before any other code runs. These, and readFileSync with utf8, call no
// fs function another module can patch, so such patches never see the probe.
const {
  closeSync,
  copyFileSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} = fs;

const MAX_RECORDS = 400;
const MAX_SAMPLES = 120;
const MAX_THREADS = 64;
const MIN_MEASURE_MS = 10;
const SAMPLE_MS = 500;
const WATCH_MS = 50;
const WATCH_LIMIT_MS = 120_000;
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
const KNOWN_GENERATORS = new Set([
  '@nx/js:lib',
  '@nx/js:library',
  '@nx/workspace:npm-package',
]);
// Marks have no duration, so these are recorded by name to anchor timelines.
const KNOWN_MARKS = new Set([
  'code-loading:end',
  'createProjectGraphAsync:end',
  'init-local',
  'workspace-context',
  'workspace-context:end',
]);
// nx's own measure names, from run 1. A plugin part outside PLUGINS and any
// other name are recorded as placeholders.
const STATIC_MEASURES = new Set([
  'build typescript dependencies',
  'build-project-configs',
  'cache-results',
  'code-loading',
  'createDependencies',
  'createMetadata',
  'createNodes:merge',
  'createProjectGraphAsync',
  'flush sync generator changes to disk',
  'get-sync-generators-changes',
  'get-workspace-files',
  'hashMultipleTasks',
  'loadDefaultNxPlugins',
  'loadSpecifiedNxPlugins',
  'locateTouchedProjects',
  'preTasksExecution',
  'read cache',
  'run-sync-generator:@nx/js:typescript-sync',
  'serialize graph',
  'task-execution',
  'total execution time for createProjectGraph()',
  'total for creating and serializing project graph',
  'workspace context init',
  'write cache',
]);
// Default plugins are measured by path, so those keep only the last segment.
const PLUGINS = new Set([
  '@nx/eslint/plugin',
  '@nx/jest/plugin',
  '@nx/js/typescript',
  '@nx/react-native/plugin',
  '@nx/rollup/plugin',
  '@nx/vite/plugin',
  'js',
  'nx/core/package-json',
  'nx/core/project-json',
  'nx/js/dependencies-and-lockfile',
  'package-json',
  'project-json',
]);
// Thread names any code can set, so only these are recorded. Native threads
// without a name inherit their creator's, such as node-MainThread.
const THREAD_KINDS = new Set([
  'DelayedTaskSche',
  'libuv-worker',
  'node-MainThread',
  'node-V8Worker',
  'SignalInspector',
  'tokio-runtime-w',
]);
// Measure names come from the code that creates them, so only nx's own
// processes report them. nx builds them from plugin, message and target names.
const NX_SCRIPT = /[\\/]nx[\\/](dist[\\/])?(bin|src)[\\/]/;
const NX_CLIENT = /[\\/]bin[\\/]nx\.js$/;
const NX_DAEMON = /[\\/]daemon[\\/]server[\\/]start\.js$/;
// Daemon message types, from packages/nx/src/daemon.
const DAEMON_MESSAGES = new Set([
  'CLEAR_CACHED_SYNC_GENERATOR_CHANGES',
  'EMIT_LOG',
  'FILE_WATCHER_REGISTERED',
  'FORCE_SHUTDOWN',
  'GET_CONFIGURE_AI_AGENTS_STATUS',
  'GET_CONTEXT_FILE_DATA',
  'GET_ESTIMATED_TASK_TIMINGS',
  'GET_FILES_IN_DIRECTORY',
  'GET_FLAKY_TASKS',
  'GET_NX_CONSOLE_STATUS',
  'GET_NX_WORKSPACE_FILES',
  'GET_PLUGIN_CAPABILITIES',
  'GET_REGISTERED_SYNC_GENERATORS',
  'GET_SYNC_GENERATOR_CHANGES',
  'GLOB',
  'HASH_GLOB',
  'HASH_MULTI_GLOB',
  'HASH_TASKS',
  'HASH_TASKS_UPFRONT',
  'MULTI_GLOB',
  'OUTPUTS_HASHES_MATCH_BATCH',
  'PING',
  'POST_TASKS_EXECUTION',
  'PRE_TASKS_EXECUTION',
  'PROCESS_IN_BACKGROUND',
  'RECORD_OUTPUTS_HASH_BATCH',
  'RECORD_TASK_RUNS',
  'REGISTER_FILE_WATCHER',
  'REGISTER_PROJECT_GRAPH_LISTENER',
  'REQUEST_FILE_DATA',
  'REQUEST_PROJECT_GRAPH',
  'REQUEST_SHUTDOWN',
  'RESET_CONFIGURE_AI_AGENTS_STATUS',
  'SELECT_AFFECTED_TASKS',
  'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL',
  'UPDATE_PROGRESS_MESSAGE',
  'UPDATE_WORKSPACE_CONTEXT',
]);
// Exit listener names nx registers.
const EXIT_LISTENERS = new Set([
  '_garbageCollector',
  'cleanup',
  'killCommands',
  'killRunningNodeProcessesOnExit',
  'killTrackedChildren',
  'processExitHandler',
  'processExitListener',
  'processOnExit',
  'removeDbConnections',
  'removeTempInstallDirectories',
]);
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
    return realpathSync(argv1);
  } catch {
    return undefined;
  }
}

function measureName(name) {
  if (typeof name !== 'string') {
    return '<other>';
  }
  if (STATIC_MEASURES.has(name)) {
    return name;
  }
  const plugin = (text) => {
    const short = text.startsWith('/')
      ? text.slice(text.lastIndexOf('/') + 1)
      : text;
    return PLUGINS.has(short) ? short : '<plugin>';
  };
  let match = /^(start-plugin-worker:|Load Nx Plugin: )(.+)$/.exec(name);
  if (match) {
    return match[1] + plugin(match[2]);
  }
  match = /^(.+):(createNodes|createDependencies|createMetadata)$/.exec(name);
  if (match) {
    return `${plugin(match[1])}:${match[2]}`;
  }
  if (/^plugin worker \d+ code loading$/.test(name)) {
    return 'plugin worker code loading';
  }
  match =
    /^(?:(.+)( round trip)|(deserialize daemon response - |daemon-message-serialization-)(.+))$/.exec(
      name
    );
  if (match) {
    const type = match[1] ?? match[4];
    const message = DAEMON_MESSAGES.has(type) ? type : '<message>';
    return match[1] !== undefined ? message + match[2] : match[3] + message;
  }
  return '<other>';
}

function integer(text) {
  return typeof text === 'string' && /^-?\d+$/.test(text)
    ? Number(text)
    : undefined;
}

function letter(text) {
  return typeof text === 'string' && /^[A-Za-z]$/.test(text) ? text : undefined;
}

// Fields of /proc/<pid>/stat after the command name, which is never recorded.
// Times are in clock ticks. `{ gone: true }` when the process no longer exists,
// undefined when the file can't be read for another reason.
function procStat(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return {
      state: letter(fields[0]),
      ppid: integer(fields[1]),
      utime: integer(fields[11]),
      stime: integer(fields[12]),
      cutime: integer(fields[13]),
      cstime: integer(fields[14]),
      threads: integer(fields[17]),
      starttime: integer(fields[19]),
      blkioTicks: integer(fields[39]),
    };
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ESRCH'
      ? { gone: true }
      : undefined;
  }
}

// [on-CPU ms, run-queue wait ms] of one thread.
function schedstat(path) {
  try {
    const [run, wait] = readFileSync(path, 'utf8').split(' ');
    const runNs = integer(run);
    const waitNs = integer(wait);
    return runNs === undefined || waitNs === undefined
      ? undefined
      : [runNs / 1e6, waitNs / 1e6];
  } catch {
    return undefined;
  }
}

function taskIds() {
  try {
    return readdirSync('/proc/self/task')
      .filter((tid) => /^\d+$/.test(tid))
      .slice(0, MAX_THREADS);
  } catch {
    return [];
  }
}

function schedstatOfAllThreads() {
  let total;
  for (const tid of taskIds()) {
    const sched = schedstat(`/proc/self/task/${tid}/schedstat`);
    if (sched) {
      total = total
        ? [total[0] + sched[0], total[1] + sched[1]]
        : [sched[0], sched[1]];
    }
  }
  return total;
}

// One [kind, state, syscall number] per thread: what each thread waits in.
function threadSnapshot() {
  const threads = [];
  for (const tid of taskIds()) {
    let kind;
    let state;
    let call;
    try {
      const text = readFileSync(`/proc/self/task/${tid}/stat`, 'utf8');
      const close = text.lastIndexOf(')');
      const name = text.slice(text.indexOf('(') + 1, close);
      kind =
        Number(tid) === process.pid
          ? 'main'
          : THREAD_KINDS.has(name)
            ? name
            : '<other>';
      state = letter(text.slice(close + 2, close + 3));
    } catch {}
    try {
      const first = readFileSync(`/proc/self/task/${tid}/syscall`, 'utf8')
        .split(' ', 1)[0]
        .trim();
      call = first === 'running' ? first : integer(first);
    } catch {}
    threads.push([kind, state, call]);
  }
  return threads.length > 0 ? threads : undefined;
}

// [some, full] stall totals in ms.
function pressure(path) {
  try {
    const text = readFileSync(path, 'utf8');
    const some = /^some .*total=(\d+)/m.exec(text);
    const full = /^full .*total=(\d+)/m.exec(text);
    return [
      some ? Number(some[1]) / 1000 : undefined,
      full ? Number(full[1]) / 1000 : undefined,
    ];
  } catch {
    return undefined;
  }
}

function cgroupCpu() {
  try {
    const text = readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8');
    const value = (key) => {
      const match = new RegExp(`^${key} (\\d+)$`, 'm').exec(text);
      return match ? Number(match[1]) : undefined;
    };
    const usage = value('usage_usec');
    const throttled = value('throttled_usec');
    return {
      usageMs: usage === undefined ? undefined : usage / 1000,
      periods: value('nr_periods'),
      throttledPeriods: value('nr_throttled'),
      throttledMs: throttled === undefined ? undefined : throttled / 1000,
    };
  } catch {
    return undefined;
  }
}

// Host-wide (/proc) and container (cgroup) stall totals, CPU throttling and load.
function systemSnapshot() {
  let load1;
  let freeMb;
  let cpus;
  try {
    load1 = os.loadavg()[0];
    freeMb = os.freemem() / 1048576;
    cpus = os.availableParallelism();
  } catch {}
  return {
    load1,
    freeMb,
    cpus,
    hostPressure: {
      cpu: pressure('/proc/pressure/cpu'),
      io: pressure('/proc/pressure/io'),
      memory: pressure('/proc/pressure/memory'),
    },
    cgroupPressure: {
      cpu: pressure('/sys/fs/cgroup/cpu.pressure'),
      io: pressure('/sys/fs/cgroup/io.pressure'),
      memory: pressure('/sys/fs/cgroup/memory.pressure'),
    },
    cgroupCpu: cgroupCpu(),
  };
}

// rawListeners reads no property of a listener, unlike listeners(), and only
// own data properties of non-Proxy functions are read, so no listener code runs.
function ownValue(target, key) {
  if (typeof target !== 'function' || types.isProxy(target)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function listenerNames(event) {
  try {
    return process.rawListeners(event).map((raw) => {
      // once() registers a wrapper that holds the listener.
      const listener = ownValue(raw, 'listener') ?? raw;
      const name = ownValue(listener, 'name');
      return !name ? '<anon>' : EXIT_LISTENERS.has(name) ? name : '<other>';
    });
  } catch {
    return undefined;
  }
}

function activeResources() {
  try {
    const counts = {};
    for (const type of process.getActiveResourcesInfo()) {
      const key = /^[A-Za-z]{1,40}$/.test(type) ? type : '<other>';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  } catch {
    return undefined;
  }
}

function install(file) {
  const origin = performance.timeOrigin;
  const script = scriptPath();
  const isNx = !!script && NX_SCRIPT.test(script);
  const isClient = isNx && NX_CLIENT.test(script);
  const isDaemon = isNx && NX_DAEMON.test(script);
  const isDetailed = isClient || isDaemon;
  let records = 0;
  const write = (event, getData, uncapped = false) => {
    if (!uncapped && records++ >= MAX_RECORDS) return;
    try {
      const line =
        JSON.stringify({
          pid: process.pid,
          event,
          at: dateNow(),
          ...getData(),
        }) + '\n';
      const fd = openSync(file, 'a');
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
    } catch {}
  };

  write('start', () => {
    let cwd;
    try {
      cwd = basename(process.cwd());
    } catch {}
    const command = process.argv[2];
    const generator = process.argv[3];
    return {
      ppid: process.ppid,
      start: origin,
      cwd,
      script: script ? basename(script) : undefined,
      command: KNOWN_COMMANDS.has(command) ? command : undefined,
      generator:
        (command === 'g' || command === 'generate') &&
        KNOWN_GENERATORS.has(generator)
          ? generator
          : undefined,
      ...systemSnapshot(),
    };
  });

  const writeEntries = (entries) => {
    for (const entry of entries) {
      const name = entry.name;
      if (entry.entryType === 'mark') {
        if (KNOWN_MARKS.has(name)) {
          write('mark', () => ({ name, start: origin + entry.startTime }));
        }
      } else if (entry.duration >= MIN_MEASURE_MS) {
        write('measure', () => ({
          name: measureName(name),
          start: origin + entry.startTime,
          ms: entry.duration,
        }));
      }
    }
  };

  // packages/nx/src/native/index.js copies the binding into the shared native
  // cache with copyFileSync, read from fs when that module loads. The cache
  // directory is read first: an empty one was wiped, and an existing final
  // entry means the cached copy was judged stale.
  fs.copyFileSync = function (src, dest) {
    const isBinding =
      records < MAX_RECORDS &&
      typeof src === 'string' &&
      src.endsWith('.node') &&
      typeof dest === 'string';
    let entries;
    let finalExists;
    let bytes;
    if (isBinding) {
      try {
        const names = readdirSync(dirname(dest));
        entries = names.length;
        // The loader copies to `<key>-<Math.random()><file>` and renames it to
        // `<key>-<file>`, where the key ends in 12 hex digits.
        const parts = /^(.+-[0-9a-f]{12}-)0\.\d+(.+)$/.exec(basename(dest));
        finalExists = parts ? names.includes(parts[1] + parts[2]) : undefined;
      } catch {}
      try {
        bytes = statSync(src).size;
      } catch {}
    }
    const t = clock();
    let ok = false;
    try {
      const result = copyFileSync.apply(this, arguments);
      ok = true;
      return result;
    } finally {
      if (isBinding) {
        write('copy', () => ({
          src: basename(src),
          dest: basename(dest),
          ok,
          ms: clock() - t,
          entries,
          finalExists,
          bytes,
        }));
      }
    }
  };

  const dlopen = process.dlopen;
  process.dlopen = function (module, filename) {
    const t = clock();
    let ok = false;
    try {
      const result = dlopen.apply(this, arguments);
      ok = true;
      return result;
    } finally {
      write('dlopen', () => ({
        file: typeof filename === 'string' ? basename(filename) : undefined,
        ok,
        ms: clock() - t,
      }));
    }
  };

  // Every 500 ms: lateness shows the main thread blocked, CPU shows work, and
  // run-queue wait shows waiting for a CPU. What is left is waiting on I/O,
  // a child or another process.
  if (isDetailed) {
    try {
      let samples = 0;
      let last = clock();
      let lastCpu = process.cpuUsage();
      let lastSched = schedstat('/proc/self/schedstat');
      const sampler = setInterval(() => {
        try {
          const now = clock();
          const cpu = process.cpuUsage(lastCpu);
          const sched = schedstat('/proc/self/schedstat');
          write(
            'sample',
            () => ({
              lateMs: now - last - SAMPLE_MS,
              cpuMs: (cpu.user + cpu.system) / 1000,
              runMs: sched && lastSched ? sched[0] - lastSched[0] : undefined,
              waitMs: sched && lastSched ? sched[1] - lastSched[1] : undefined,
            }),
            true
          );
          last = now;
          lastCpu = process.cpuUsage();
          lastSched = sched;
          if (++samples >= MAX_SAMPLES) {
            clearInterval(sampler);
          }
        } catch {}
      }, SAMPLE_MS);
      sampler.unref();
    } catch {}
  }

  // The daemon's parent is the nx client that spawned it, and its grandparent
  // runs that client (native pnpm for `pnpm exec nx`). Their states, one
  // letter per 50 ms run-length encoded, and the moment each one dies place the
  // time between a client's 'exit' event and its parent's exit.
  let flushWatch = () => {};
  if (isDaemon) {
    try {
      const startPpid = process.ppid;
      const parentStat = procStat(startPpid);
      const targets = [
        { who: 'parent', pid: startPpid, stat: parentStat },
        {
          who: 'grandparent',
          pid: parentStat?.ppid,
          stat:
            parentStat?.ppid === undefined
              ? undefined
              : procStat(parentStat.ppid),
        },
      ].filter((target) => target.stat?.starttime !== undefined);
      for (const target of targets) {
        target.history = '';
        target.run = { state: undefined, count: 0 };
      }
      const startedAt = clock();
      let lastTick = startedAt;
      let maxLateMs = 0;
      let reparentedAt;
      let reparentWritten = false;
      let timer;
      const writeReparented = () => {
        if (reparentedAt !== undefined && !reparentWritten) {
          reparentWritten = true;
          write('reparented', () => ({ reparentedAt }), true);
        }
      };
      const close = (target) => {
        if (target.run.count > 0) {
          target.history += `${target.run.state ?? '?'}${target.run.count}`;
          target.run = { state: undefined, count: 0 };
        }
      };
      const report = (target) => {
        if (target.reported) return;
        target.reported = true;
        close(target);
        write(
          'watch',
          () => ({
            who: target.who,
            history: target.history.slice(0, 2000),
            deadAt: target.deadAt,
            goneAt: target.goneAt,
            last: target.last,
            maxLateMs,
          }),
          true
        );
      };
      flushWatch = () => {
        clearInterval(timer);
        writeReparented();
        for (const target of targets) {
          report(target);
        }
      };
      timer = setInterval(() => {
        try {
          const now = clock();
          maxLateMs = Math.max(maxLateMs, now - lastTick - WATCH_MS);
          lastTick = now;
          if (reparentedAt === undefined && process.ppid !== startPpid) {
            reparentedAt = origin + now;
            writeReparented();
          }
          for (const target of targets) {
            if (target.reported) continue;
            const stat = procStat(target.pid);
            if (stat === undefined) {
              continue;
            }
            if (stat.gone || stat.starttime !== target.stat.starttime) {
              target.goneAt = origin + now;
              target.deadAt ??= target.goneAt;
              report(target);
              continue;
            }
            if (stat.state === 'Z' || stat.state === 'X') {
              target.deadAt ??= origin + now;
            } else {
              target.last = {
                state: stat.state,
                threads: stat.threads,
                utime: stat.utime,
                stime: stat.stime,
                blkioTicks: stat.blkioTicks,
              };
            }
            if (stat.state === target.run.state) {
              target.run.count++;
            } else {
              close(target);
              target.run = { state: stat.state, count: 1 };
            }
          }
          if (
            (reparentWritten && targets.every((target) => target.reported)) ||
            now - startedAt > WATCH_LIMIT_MS
          ) {
            flushWatch();
          }
        } catch {}
      }, WATCH_MS);
      timer.unref();
    } catch {}
  }

  // The records before and after nx's own 'exit' listeners show what the
  // process still waits for once its work is done.
  let exitStartedAt;
  let exitCpu;
  const onExit = (code) => {
    // Node keeps every mark and measure, and nx never clears them. Reading them
    // here, not through a PerformanceObserver, keeps the event loop unchanged:
    // an observer's callback is one more loop turn, where unref'd timers fire.
    if (isNx) {
      try {
        writeEntries(performance.getEntriesByType('mark'));
        writeEntries(performance.getEntriesByType('measure'));
      } catch {}
    }
    try {
      flushWatch();
    } catch {}
    write(
      'exit',
      () => {
        const cpu = process.cpuUsage();
        const usage = process.resourceUsage();
        const elu = performance.eventLoopUtilization();
        return {
          code,
          userMs: cpu.user / 1000,
          systemMs: cpu.system / 1000,
          fsRead: usage.fsRead,
          fsWrite: usage.fsWrite,
          voluntarySwitches: usage.voluntaryContextSwitches,
          involuntarySwitches: usage.involuntaryContextSwitches,
          maxRssKb: usage.maxRSS,
          idleMs: elu.idle,
          activeMs: elu.active,
          self: procStat('self'),
          mainSched: schedstat('/proc/self/schedstat'),
          resources: activeResources(),
          threads: isDetailed ? threadSnapshot() : undefined,
          ...systemSnapshot(),
        };
      },
      true
    );
    exitStartedAt = clock();
    exitCpu = process.cpuUsage();
  };
  const afterExit = (listeners) => {
    write(
      'exited',
      () => {
        const cpu = process.cpuUsage(exitCpu);
        return {
          ms: clock() - exitStartedAt,
          userMs: cpu.user / 1000,
          systemMs: cpu.system / 1000,
          listeners,
          allSched: isDetailed ? schedstatOfAllThreads() : undefined,
          threads: isDetailed ? threadSnapshot() : undefined,
        };
      },
      true
    );
  };
  // An 'exit' listener would count toward the process's listener limit, whose
  // warning goes to stderr.
  const emit = process.emit;
  process.emit = function (event, code) {
    if (event !== 'exit' || this !== process) {
      return emit.apply(this, arguments);
    }
    let listeners;
    try {
      listeners = listenerNames('exit');
      onExit(typeof code === 'number' ? code : undefined);
    } catch {}
    try {
      return emit.apply(this, arguments);
    } finally {
      try {
        afterExit(listeners);
      } catch {}
    }
  };
}
