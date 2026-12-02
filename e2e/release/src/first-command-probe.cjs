'use strict';
// Temporary CI probe, never merge. setup.ts loads it through NODE_OPTIONS into
// every Node process a release suite starts with its env, and prints the records
// after each test file. It must not change a process's behavior or output, except
// for nx's compile cache: nx processes write it right after their exit listeners
// instead of after the 'exit' event, and setup.ts picks per test file whether
// they keep nx's directory, get one of their own or run without the cache.
// NODE_DEBUG_NATIVE=COMPILE_CACHE prints the extra flush to stderr. The other
// visible trace is a probe frame in the stack of an error thrown through
// process.emit, fs.copyFileSync or process.dlopen. Records hold only numbers,
// file, directory and device names, and words from the fixed sets below.
const fs = require('fs');
const nodeModule = require('module');
const os = require('os');
const { basename, dirname, join } = require('path');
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
let enableCompileCache;
let flushCompileCache;
let getCompileCacheDir;
try {
  ({ enableCompileCache, flushCompileCache, getCompileCacheDir } = nodeModule);
} catch {}
// Another process with the suite's env could put a FIFO or a symlink in the
// records file's place: opening fails instead of blocking or following it.
const APPEND_FLAGS =
  fs.constants.O_WRONLY |
  fs.constants.O_APPEND |
  fs.constants.O_CREAT |
  (fs.constants.O_NONBLOCK ?? 0) |
  (fs.constants.O_NOFOLLOW ?? 0);

const MAX_RECORDS = 400;
const MAX_SAMPLES = 120;
const MAX_THREADS = 64;
const MIN_MEASURE_MS = 10;
const SAMPLE_MS = 500;
const WATCH_MS = 50;
const WATCH_LIMIT_MS = 120_000;
const MAX_RUNS = 200;
const MAX_BOUNDARIES = 40;
// nx's compile cache root (packages/nx/src/utils/nx-tmp-dir.ts).
const NX_TMP_DIR = '/tmp/.nx';
const COMPILE_CACHE_ARMS = new Set(['off', 'private', 'shared']);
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
const NX_PLUGIN_WORKER = /[\\/]plugins[\\/]isolation[\\/]plugin-worker\.js$/;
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
// Kernel functions a blocked task commonly waits in, as /proc/<pid>/wchan names
// them: lock and sleep primitives are skipped, so the caller shows. Any other
// name is recorded as '?' and the 32-bit FNV-1a hash of the name, which the
// kernel release in the daemon's start record lets us resolve.
const WCHANS = new Set([
  '__alloc_pages_slowpath',
  '__bread_gfp',
  '__filemap_fdatawait_range',
  '__filemap_get_folio',
  '__folio_lock',
  '__fput',
  '__lock_page',
  '__percpu_down_read',
  '__vm_munmap',
  '__wait_on_buffer',
  'add_transaction_credits',
  'balance_dirty_pages',
  'balance_dirty_pages_ratelimited_flags',
  'blk_mq_get_tag',
  'blkcg_maybe_throttle_current',
  'do_epoll_wait',
  'do_exit',
  'do_fsync',
  'do_futex',
  'do_group_exit',
  'do_nanosleep',
  'do_renameat2',
  'do_select',
  'do_sys_poll',
  'do_truncate',
  'do_unlinkat',
  'do_user_addr_fault',
  'do_vmi_munmap',
  'do_wait',
  'ep_poll',
  'evict',
  'exit_files',
  'exit_mm',
  'exit_mmap',
  'ext4_alloc_da_blocks',
  'ext4_da_write_begin',
  'ext4_evict_inode',
  'ext4_rename',
  'ext4_sync_file',
  'ext4_truncate',
  'ext4_unlink',
  'ext4_writepages',
  'file_write_and_wait_range',
  'filemap_fault',
  'filemap_fdatawait_range',
  'filemap_get_pages',
  'filemap_write_and_wait_range',
  'filename_create',
  'folio_wait_bit',
  'folio_wait_bit_common',
  'folio_wait_writeback',
  'futex_do_wait',
  'futex_wait',
  'futex_wait_queue',
  'futex_wait_queue_me',
  'generic_perform_write',
  'hrtimer_nanosleep',
  'iterate_dir',
  'jbd2__journal_start',
  'jbd2_complete_transaction',
  'jbd2_journal_stop',
  'jbd2_log_wait_commit',
  'kernel_clone',
  'kernel_wait4',
  'lock_mm_and_find_vma',
  'lock_rename',
  'lookup_slow',
  'mem_cgroup_handle_over_high',
  'mmap_region',
  'mmput',
  'open_last_lookups',
  'ovl_copy_up_flags',
  'ovl_copy_up_one',
  'path_openat',
  'percpu_rwsem_wait',
  'pipe_read',
  'pipe_write',
  'rq_qos_wait',
  'shrink_folio_list',
  'start_this_handle',
  'submit_bio_wait',
  'synchronize_rcu',
  'task_work_run',
  'throttle_direct_reclaim',
  'truncate_inode_pages_final',
  'truncate_inode_pages_range',
  'try_to_free_mem_cgroup_pages',
  'unix_stream_read_generic',
  'unmap_vmas',
  'vfs_fsync_range',
  'vfs_rename',
  'vfs_unlink',
  'vm_mmap_pgoff',
  'wait_on_page_bit_common',
  'wait_task_inactive',
  'wait_transaction_locked',
  'wait_woken',
  'walk_component',
  'wbt_wait',
  'writeback_single_inode',
  'xfs_ilock',
  'xfs_log_force_seq',
  'xfs_trans_alloc',
  'xlog_grant_head_wait',
]);
// Mount options that say how a filesystem syncs and journals. A number after
// '=' is kept; every other option is dropped.
const MOUNT_OPTIONS = new Set([
  'auto_da_alloc',
  'barrier',
  'barrier=N',
  'commit=N',
  'data=journal',
  'data=ordered',
  'data=writeback',
  'delalloc',
  'dioread_nolock',
  'discard',
  'journal_async_commit',
  'journal_checksum',
  'lazytime',
  'noatime',
  'noauto_da_alloc',
  'nobarrier',
  'nodelalloc',
  'nodiscard',
  'relatime',
  'ro',
  'rw',
  'sync',
  'volatile',
]);
// FUSE adds a subtype the mounting program picks, so it is recorded as 'fuse'.
const FS_TYPES = new Set([
  '9p',
  'btrfs',
  'ext2',
  'ext3',
  'ext4',
  'f2fs',
  'fuse',
  'fuseblk',
  'nfs',
  'nfs4',
  'overlay',
  'ramfs',
  'tmpfs',
  'virtiofs',
  'xfs',
  'zfs',
]);
const MAX_DEVICES = 8;
const KERNEL_FLAVORS = new Set([
  'aws',
  'azure',
  'cloud',
  'gcp',
  'generic',
  'kvm',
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
      // PF_EXITING (0x4) is set once the kernel has begun tearing it down.
      flags: integer(fields[6]),
      minflt: integer(fields[7]),
      majflt: integer(fields[9]),
      utime: integer(fields[11]),
      stime: integer(fields[12]),
      cutime: integer(fields[13]),
      cstime: integer(fields[14]),
      threads: integer(fields[17]),
      starttime: integer(fields[19]),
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

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Reading wchan takes a spinlock only. /proc/<pid>/syscall is not read: for a
// task still on a run queue the kernel puts the reader to sleep until it leaves.
function wchan(path) {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (raw === '' || raw === '0') {
      return undefined;
    }
    const name = raw.replace(
      /\.(?:isra|constprop|part|cold|llvm)(?:\.\d+)?/g,
      ''
    );
    if (WCHANS.has(name)) {
      return name;
    }
    return /^[A-Za-z_][\w.]{0,127}$/.test(name) ? `?${fnv1a(name)}` : '<other>';
  } catch {
    return undefined;
  }
}

function threadKind(tid, pid, statText) {
  if (Number(tid) === pid) {
    return 'main';
  }
  const name = statText.slice(
    statText.indexOf('(') + 1,
    statText.lastIndexOf(')')
  );
  return THREAD_KINDS.has(name) ? name : '<other>';
}

// One [kind, state, wait site] per thread of this process.
function threadSnapshot() {
  const threads = [];
  for (const tid of taskIds()) {
    let kind;
    let state;
    try {
      const text = readFileSync(`/proc/self/task/${tid}/stat`, 'utf8');
      kind = threadKind(tid, process.pid, text);
      state = letter(text.slice(text.lastIndexOf(')') + 2).slice(0, 1));
    } catch {}
    threads.push([kind, state, wchan(`/proc/self/task/${tid}/wchan`)]);
  }
  return threads.length > 0 ? threads : undefined;
}

// Bytes this process caused to be read and written, by syscalls and on disk.
function procIo(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/io`, 'utf8');
    const value = (key) => {
      const match = new RegExp(`^${key}: (\\d+)$`, 'm').exec(text);
      return match ? Number(match[1]) : undefined;
    };
    return [
      value('rchar'),
      value('wchar'),
      value('read_bytes'),
      value('write_bytes'),
      value('cancelled_write_bytes'),
    ];
  } catch {
    return undefined;
  }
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

function firstNumber(text, regex) {
  const match = regex.exec(text);
  return match ? Number(match[1]) : undefined;
}

// Where the disk backs up: per device, [I/Os in flight, ms busy, weighted ms
// queued, sectors written]; per ext4 journal, [transactions, then average ms
// waiting for, locked in, flushing ordered data for and logging a transaction,
// then average commit us]; dirty and writeback pages host-wide and in the
// container; and the container's bytes and I/Os per device.
function diskSnapshot() {
  const result = {};
  try {
    const devices = {};
    for (const line of readFileSync('/proc/diskstats', 'utf8').split('\n')) {
      const fields = line.trim().split(/\s+/);
      const name = fields[2];
      if (
        !name ||
        !/^[a-z0-9-]{1,32}$/.test(name) ||
        /^(loop|ram|zram|sr)/.test(name) ||
        !(integer(fields[3]) + integer(fields[7]))
      ) {
        continue;
      }
      devices[name] = [
        integer(fields[11]),
        integer(fields[12]),
        integer(fields[13]),
        integer(fields[9]),
      ];
      if (Object.keys(devices).length >= MAX_DEVICES) break;
    }
    result.devices = devices;
  } catch {}
  try {
    const journals = {};
    for (const name of readdirSync('/proc/fs/jbd2').slice(0, MAX_DEVICES)) {
      if (!/^[a-z0-9-]{1,40}$/.test(name)) continue;
      try {
        const text = readFileSync(`/proc/fs/jbd2/${name}/info`, 'utf8');
        journals[name] = [
          firstNumber(text, /^(\d+) transactions/m),
          firstNumber(text, /(\d+)ms waiting for transaction/),
          firstNumber(text, /(\d+)ms transaction was being locked/),
          firstNumber(text, /(\d+)ms flushing data/),
          firstNumber(text, /(\d+)ms logging transaction/),
          firstNumber(text, /(\d+)us average transaction commit time/),
        ];
      } catch {}
    }
    result.journals = journals;
  } catch {}
  try {
    const text = readFileSync('/proc/vmstat', 'utf8');
    result.hostDirtyPages = [
      firstNumber(text, /^nr_dirty (\d+)$/m),
      firstNumber(text, /^nr_writeback (\d+)$/m),
    ];
  } catch {}
  try {
    const text = readFileSync('/sys/fs/cgroup/memory.stat', 'utf8');
    result.cgroupDirtyBytes = [
      firstNumber(text, /^file_dirty (\d+)$/m),
      firstNumber(text, /^file_writeback (\d+)$/m),
    ];
  } catch {}
  try {
    const io = {};
    for (const line of readFileSync('/sys/fs/cgroup/io.stat', 'utf8')
      .split('\n')
      .slice(0, MAX_DEVICES)) {
      const match =
        /^(\d+:\d+) rbytes=(\d+) wbytes=(\d+) rios=(\d+) wios=(\d+)/.exec(line);
      if (match) {
        io[match[1]] = match.slice(2).map(Number);
      }
    }
    result.cgroupIo = io;
  } catch {}
  return result;
}

// Type and sync-related options of the filesystem holding a path.
function mountFacts(path) {
  try {
    const real = realpathSync(path);
    let best;
    for (const line of readFileSync('/proc/self/mountinfo', 'utf8').split(
      '\n'
    )) {
      const separator = line.indexOf(' - ');
      if (separator < 0) continue;
      const left = line.slice(0, separator).split(' ');
      const right = line.slice(separator + 3).split(' ');
      // mountinfo writes space, tab, newline and backslash as octal escapes.
      const mountPoint = (left[4] ?? '').replace(/\\([0-7]{3})/g, (_, code) =>
        String.fromCharCode(parseInt(code, 8))
      );
      const contains =
        mountPoint === '/' ||
        real === mountPoint ||
        real.startsWith(mountPoint + '/');
      if (mountPoint && contains && mountPoint.length >= (best?.length ?? 0)) {
        best = {
          length: mountPoint.length,
          type: right[0],
          options: `${left[5] ?? ''},${right[2] ?? ''}`.split(','),
        };
      }
    }
    if (!best) {
      return undefined;
    }
    return {
      type: FS_TYPES.has(best.type)
        ? best.type
        : best.type?.startsWith('fuse.')
          ? 'fuse'
          : '<other>',
      options: [
        ...new Set(
          best.options.filter(
            (option) =>
              /^[a-z_]{1,24}(=[a-z0-9_-]{1,24})?$/.test(option) &&
              MOUNT_OPTIONS.has(option.replace(/=\d+$/, '=N'))
          )
        ),
      ],
    };
  } catch {
    return undefined;
  }
}

// The kernel release as numbers and a known flavor, the container's CPU limit
// as [quota us or 'max', period us], and Yama's ptrace scope.
function hostFacts() {
  const facts = {};
  try {
    const release = os.release();
    facts.kernel = (release.match(/\d+/g) ?? []).slice(0, 6).map(Number);
    const flavor = release.split('-').pop();
    facts.kernelFlavor = KERNEL_FLAVORS.has(flavor) ? flavor : '<other>';
  } catch {}
  try {
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8')
      .trim()
      .split(' ');
    facts.cpuMax = [quota === 'max' ? 'max' : integer(quota), integer(period)];
  } catch {}
  try {
    facts.yama = integer(
      readFileSync('/proc/sys/kernel/yama/ptrace_scope', 'utf8').trim()
    );
  } catch {}
  return facts;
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

function sameDevice(a, b) {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return undefined;
  }
}

function install(file) {
  const origin = performance.timeOrigin;
  const script = scriptPath();
  // e2e/utils/cast-tee.cjs runs each e2e command to record its output. It is
  // part of the test harness, not a process under test.
  if (script && basename(script) === 'cast-tee.cjs') {
    return;
  }
  const isNx = !!script && NX_SCRIPT.test(script);
  const isClient = isNx && NX_CLIENT.test(script);
  const isDaemon = isNx && NX_DAEMON.test(script);
  const isDetailed = isClient || isDaemon;
  // The processes nx turns its compile cache on in (enable-compile-cache.ts).
  const usesCompileCache =
    isClient || isDaemon || (isNx && NX_PLUGIN_WORKER.test(script));
  const privateCacheDir = join(dirname(file), 'compile-cache');
  let arm;
  let cacheStatus;
  if (usesCompileCache) {
    const value = process.env.NX_E2E_FIRST_COMMAND_PROBE_ARM;
    arm = COMPILE_CACHE_ARMS.has(value) ? value : undefined;
    try {
      if (arm === 'off') {
        process.env.NX_COMPILE_CACHE = 'false';
      } else if (
        arm === 'private' &&
        typeof enableCompileCache === 'function'
      ) {
        // Node keeps the first directory a process enables, so nx's own call
        // later finds the cache on and leaves it here.
        const status = enableCompileCache(privateCacheDir)?.status;
        cacheStatus = typeof status === 'number' ? status : undefined;
      }
    } catch {}
  }
  let records = 0;
  // A tenth of a unit is enough for any value here, and it keeps each test
  // file's records under the printed limit.
  const round = (key, value) =>
    typeof value === 'number' && !Number.isInteger(value)
      ? Math.round(value * 10) / 10
      : value;
  const write = (event, getData, uncapped = false) => {
    if (!uncapped && records++ >= MAX_RECORDS) return;
    try {
      const line =
        JSON.stringify(
          {
            pid: process.pid,
            event,
            at: dateNow(),
            ...getData(),
          },
          round
        ) + '\n';
      const fd = openSync(file, APPEND_FLAGS, 0o600);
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
      arm,
      cacheStatus,
      disk: isDaemon ? diskSnapshot() : undefined,
      host: isDaemon ? hostFacts() : undefined,
      cwdFs: isDaemon ? mountFacts('.') : undefined,
      // Whether the private cache directory shares a filesystem with nx's.
      sameFs: isDaemon ? sameDevice(dirname(file), NX_TMP_DIR) : undefined,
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

  // The inode at the binding's path at load and at exit: a different inode or
  // none at exit means this process maps a file that was renamed over or
  // deleted, which the kernel frees only when the last mapping goes away.
  let bindingPath;
  const bindingStat = () => {
    try {
      const stat = statSync(bindingPath);
      return [stat.ino, stat.nlink];
    } catch (error) {
      return error?.code === 'ENOENT' ? 'gone' : undefined;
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
      let first = false;
      try {
        first =
          ok &&
          bindingPath === undefined &&
          typeof filename === 'string' &&
          filename.endsWith('.node');
        if (first) {
          bindingPath = filename;
        }
      } catch {}
      write('dlopen', () => ({
        file: typeof filename === 'string' ? basename(filename) : undefined,
        ok,
        ms: clock() - t,
        inode: first ? bindingStat() : undefined,
        fs: first && isDetailed ? mountFacts(dirname(filename)) : undefined,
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
  // runs that client (native pnpm for `pnpm exec nx`). Each run of one state
  // letter keeps when it was first and last seen, in ms after `since`: a
  // CPU-starved daemon ticks late, so a change lies between two runs. Around
  // each uninterruptible (D) run the watcher reads the target's scheduler,
  // fault and I/O counters and the container's throttling and I/O stall, and
  // during it, where the target's main thread waits. A stat read holds a
  // reference to the target's memory, and the reader frees that memory if the
  // target let go of it meanwhile: the slowest read shows that.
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
        target.runs = [];
        target.droppedRuns = 0;
        target.boundaries = 0;
        target.diskSnapshots = 0;
        target.maxReadMs = 0;
      }
      const startedAt = clock();
      const since = Math.round(origin + startedAt);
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
      const counters = (target, stat) => {
        if (target.boundaries >= MAX_BOUNDARIES) return undefined;
        target.boundaries++;
        const cpu = cgroupCpu();
        return {
          sched: schedstat(`/proc/${target.pid}/schedstat`),
          io: procIo(target.pid),
          faults: [stat.minflt, stat.majflt],
          throttled: cpu ? [cpu.throttledPeriods, cpu.throttledMs] : undefined,
          ioStall: pressure('/sys/fs/cgroup/io.pressure'),
        };
      };
      const close = (target) => {
        if (!target.run) return;
        if (target.runs.length < MAX_RUNS) {
          target.runs.push(target.run);
        } else {
          target.droppedRuns++;
        }
        target.run = undefined;
      };
      const observe = (target, stat, now) => {
        const at = Math.round(now - startedAt);
        let run = target.run;
        if (run && run.s === stat.state) {
          run.l = at;
          run.n++;
          run.tmin = Math.min(run.tmin, stat.threads);
          run.tmax = Math.max(run.tmax, stat.threads);
        } else {
          const boundary =
            stat.state === 'D' || stat.state === 'Z' || run?.s === 'D';
          close(target);
          run = target.run = {
            s: stat.state,
            f: at,
            l: at,
            n: 1,
            tmin: stat.threads,
            tmax: stat.threads,
            counters: boundary ? counters(target, stat) : undefined,
          };
          if (stat.state === 'D' && target.diskSnapshots < 8) {
            target.diskSnapshots++;
            run.disk = diskSnapshot();
          }
        }
        if (stat.state !== 'D') return;
        const site = wchan(`/proc/${target.pid}/wchan`) ?? '-';
        run.wchan ??= {};
        if (site in run.wchan || Object.keys(run.wchan).length < 6) {
          run.wchan[site] = (run.wchan[site] ?? 0) + 1;
        }
      };
      const report = (target) => {
        if (target.reported) return;
        target.reported = true;
        close(target);
        const cpu = target.deadAt === undefined ? undefined : cgroupCpu();
        write(
          'watch',
          () => ({
            who: target.who,
            since,
            runs: target.runs,
            droppedRuns: target.droppedRuns,
            lastAliveAt: target.lastAliveAt,
            deadAt: target.deadAt,
            goneAt: target.goneAt,
            last: target.last,
            maxLateMs,
            maxReadMs: target.maxReadMs,
            end:
              target.deadAt === undefined
                ? undefined
                : {
                    throttled: cpu
                      ? [cpu.throttledPeriods, cpu.throttledMs]
                      : undefined,
                    ioStall: pressure('/sys/fs/cgroup/io.pressure'),
                    disk: diskSnapshot(),
                  },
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
            const readStart = clock();
            const stat = procStat(target.pid);
            target.maxReadMs = Math.max(target.maxReadMs, clock() - readStart);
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
              target.lastAliveAt = origin + now;
              target.last = {
                state: stat.state,
                threads: stat.threads,
                utime: stat.utime,
                stime: stat.stime,
                flags: stat.flags,
                minflt: stat.minflt,
                majflt: stat.majflt,
              };
            }
            observe(target, stat, now);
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
          binding: bindingPath === undefined ? undefined : bindingStat(),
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
  // Which directory the compile cache is on in: nx's, the private one or none.
  const cacheKind = () => {
    try {
      const dir = getCompileCacheDir();
      if (typeof dir !== 'string' || dir === '') {
        return 'none';
      }
      if (dir === privateCacheDir || dir.startsWith(privateCacheDir + '/')) {
        return 'private';
      }
      return dir.startsWith(NX_TMP_DIR + '/') ? 'shared' : '<other>';
    } catch {
      return undefined;
    }
  };
  const moduleCount = () => {
    try {
      const cache = require.cache;
      const count = types.isProxy(cache)
        ? undefined
        : Object.keys(cache).length;
      return Number.isInteger(count) ? count : undefined;
    } catch {
      return undefined;
    }
  };
  // Node writes the compile cache once the 'exit' event is over, so its time
  // is otherwise part of the exit tail. Writing it here times it, and Node then
  // finds nothing left to write.
  let flushed = false;
  const flushCache = () => {
    if (!usesCompileCache || flushed) return;
    flushed = true;
    const t = clock();
    let ok = false;
    try {
      if (typeof flushCompileCache === 'function') {
        flushCompileCache();
        ok = true;
      }
    } catch {}
    write(
      'flushed',
      () => ({
        ms: clock() - t,
        ok,
        modules: moduleCount(),
        cache: cacheKind(),
      }),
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
      try {
        flushCache();
      } catch {}
    }
  };
}
