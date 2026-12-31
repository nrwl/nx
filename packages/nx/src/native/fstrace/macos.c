// Injected through DYLD_INSERT_LIBRARIES. Records read-opens, including ones that failed,
// path checks, writes and directory listings to $FSTRACE_OUT.
// Binaries dyld would strip the variable from are started as ad-hoc re-signed copies kept
// in $FSTRACE_SIP_DIR, so tracing continues below them.
//
// This is C, not Rust, for two reasons. The copies of Apple's binaries are arm64e, and
// dyld will not load an arm64 library into them, but Rust's arm64e-apple-darwin target is
// tier 3 and builds only on nightly with -Zbuild-std. Hooking open and openat also means
// defining C-variadic functions, which stable Rust cannot do.

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <libkern/OSByteOrder.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <mach-o/fat.h>
#include <mach-o/loader.h>
#include <os/lock.h>
#include <paths.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <sys/attr.h>
#include <sys/mman.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

#define CS_RESTRICT 0x800
#define CS_REQUIRE_LV 0x2000
#define CS_RUNTIME 0x10000
#define CSMAGIC_EMBEDDED_SIGNATURE 0xfade0cc0
#define CSMAGIC_CODEDIRECTORY 0xfade0c02
#define CSMAGIC_EMBEDDED_ENTITLEMENTS 0xfade7171
#define DYLD_ENTITLEMENT "com.apple.security.cs.allow-dyld-environment-variables"
#define DLV_ENTITLEMENT "com.apple.security.cs.disable-library-validation"

static const char *const CARRIED_VARS[] = {"DYLD_INSERT_LIBRARIES", "FSTRACE_OUT", "FSTRACE_SIP_DIR"};
#define NCARRIED (sizeof CARRIED_VARS / sizeof CARRIED_VARS[0])

static char *g_carried[NCARRIED];
static int g_log = -1;
static const char *g_sip_dir;

// ---------------------------------------------------------------------------------------
// Event log

// The log starts with `!calls: <8 digits>`, which the worker rewrites once a call's `!begin`
// is in the log. NULL when the log has no such line, and then every event is logged.
static const char CALLS_LABEL[] = "!calls: ";
#define CALLS_LABEL_LEN (sizeof CALLS_LABEL - 1)
static const _Atomic uint64_t *g_calls;

// Hashes of the lines this process logged. The host credits a line to the calls open when it
// was written, so a line is skipped only while the call count it was logged under stands.
#define SEEN_SLOTS (1 << 15)
#define SEEN_PROBES 8
static _Atomic uint64_t g_seen[SEEN_SLOTS];

static void map_calls(void) {
  char label[CALLS_LABEL_LEN];
  struct stat st;
  if (fstat(g_log, &st) != 0 || st.st_size < 16) return;
  if (pread(g_log, label, sizeof label, 0) != sizeof label || memcmp(label, CALLS_LABEL, sizeof label) != 0) return;
  void *page = mmap(NULL, 16, PROT_READ, MAP_SHARED, g_log, 0);
  if (page != MAP_FAILED) g_calls = (const _Atomic uint64_t *)page + 1;
}

// The plugin worker, which starts with $FSTRACE_BUFFER set, keeps its lines here and writes them
// when it opens the log, as it does to mark where a call begins and ends. Any other process
// writes each line as it comes, since one that is killed would lose what it kept.
static struct {
  pid_t owner;
  const char *log;
  os_unfair_lock lock;
  size_t len;
  char lines[1 << 16];
} g_buffer = {.lock = OS_UNFAIR_LOCK_INIT};

static int buffers(void) { return g_buffer.owner && g_buffer.owner == getpid(); }

// Call with the lock held. A failed write leaves the log short, so it says so.
static void write_buffer(void) {
  static const char LOST[] = "!untraced the log could not be written\n";
  if (g_buffer.len && write(g_log, g_buffer.lines, g_buffer.len) != (ssize_t)g_buffer.len)
    write(g_log, LOST, sizeof LOST - 1);
  g_buffer.len = 0;
}

static int emit(const char *line, size_t n) {
  // Never waits for the lock: a signal handler may have interrupted its holder.
  if (n > sizeof g_buffer.lines || !buffers() || !os_unfair_lock_trylock(&g_buffer.lock))
    return write(g_log, line, n) == (ssize_t)n;
  if (g_buffer.len + n > sizeof g_buffer.lines) write_buffer();
  memcpy(g_buffer.lines + g_buffer.len, line, n);
  g_buffer.len += n;
  os_unfair_lock_unlock(&g_buffer.lock);
  return 1;
}

// Before the log is opened, so what is appended next follows every line kept so far.
static void flush_before_opening(const char *path) {
  if (!buffers() || !path || strcmp(path, g_buffer.log) != 0) return;
  int saved = errno;
  os_unfair_lock_lock(&g_buffer.lock);
  write_buffer();
  os_unfair_lock_unlock(&g_buffer.lock);
  errno = saved;
}

// Appends a complete line unless this process already logged it during the current call. The
// line is remembered only once written, so racing threads can repeat it but not lose it.
static void write_once(const char *line, size_t n) {
  if (!g_calls) {
    emit(line, n);
    return;
  }
  uint64_t key = 0xcbf29ce484222325u ^ atomic_load_explicit(g_calls, memory_order_relaxed);
  for (size_t i = 0; i < n; i += sizeof key) {
    uint64_t word = 0;
    memcpy(&word, line + i, n - i < sizeof word ? n - i : sizeof word);
    key = (key ^ word) * 0x9e3779b97f4a7c15u;
    key ^= key >> 32;
  }
  if (!key) key = 1;
  _Atomic uint64_t *slot = &g_seen[key % SEEN_SLOTS];
  for (size_t i = 0; i < SEEN_PROBES; i++) {
    _Atomic uint64_t *at = &g_seen[(key + i) % SEEN_SLOTS];
    uint64_t seen = atomic_load_explicit(at, memory_order_relaxed);
    if (seen == key) return;
    if (!seen) {
      slot = at;
      break;
    }
  }
  if (emit(line, n)) atomic_store_explicit(slot, key, memory_order_relaxed);
}

static const char UNRECORDABLE[] = "!untraced a path the log cannot hold\n";

// Nx removes the log when the worker exits. A process that outlives it, such as a build
// tool's daemon, stops logging within a second instead of appending to the removed file for
// the rest of its life. The fd is left open, since another thread may be writing to it.
static int logging(void) {
  static _Atomic time_t checked_at;
  if (g_log < 0) return 0;
  time_t now = time(NULL);
  if (atomic_exchange_explicit(&checked_at, now, memory_order_relaxed) == now) return 1;
  int saved = errno;
  struct stat st;
  if (fstat(g_log, &st) == 0 && st.st_nlink == 0) g_log = -1;
  errno = saved;
  return g_log >= 0;
}

// A path that cannot be written exactly on one line is reported untraced, so it is never
// fingerprinted under the wrong name.
static void write_line(const char *prefix, const char *path) {
  if (!logging() || !path) return;
  char buf[PATH_MAX * 2 + 32];
  size_t before = strlen(prefix), n = strlen(path);
  if (before + n >= sizeof buf || memchr(path, '\n', n) || memchr(path, '\r', n)) {
    write_once(UNRECORDABLE, sizeof UNRECORDABLE - 1);
    return;
  }
  memcpy(buf, prefix, before);
  memcpy(buf + before, path, n);
  buf[before + n] = '\n';
  write_once(buf, before + n + 1);
}

static void record_as(const char *prefix, int dirfd, const char *path) {
  int saved = errno;
  if (!logging() || !path) {
    errno = saved;
    return;
  }
  if (path[0] == '/') {
    write_line(prefix, path);
  } else {
    char dir[PATH_MAX], full[PATH_MAX * 2 + 2];
    int ok = dirfd == AT_FDCWD ? getcwd(dir, sizeof dir) != NULL : fcntl(dirfd, F_GETPATH, dir) == 0;
    int n = ok ? snprintf(full, sizeof full, "%s/%s", dir, path) : -1;
    if (n > 0 && (size_t)n < sizeof full)
      write_line(prefix, full);
    else
      write_once(UNRECORDABLE, sizeof UNRECORDABLE - 1);
  }
  errno = saved;
}

static void record(int dirfd, const char *path) { record_as("", dirfd, path); }

// Marks a child started by a traced process, whose environment reads no hook sees.
static void record_exec(const char *path) {
  int saved = errno;
  write_line("!exec ", path);
  errno = saved;
}

// Marks an exec whose subtree is not traced, so a consumer can distrust the read list.
static void record_untraced(const char *path) {
  int saved = errno;
  write_line("!untraced ", path);
  errno = saved;
}

// Logs `!list <dir>` for a directory whose entries were read through `fd`.
static void record_listing(int fd) {
  if (!logging()) return;
  int saved = errno;
  char dir[PATH_MAX];
  if (fcntl(fd, F_GETPATH, dir) == 0)
    write_line("!list ", dir);
  else
    write_once(UNRECORDABLE, sizeof UNRECORDABLE - 1);
  errno = saved;
}

static int reads(int flags) { return (flags & O_ACCMODE) != O_WRONLY && !(flags & O_DIRECTORY); }

// A readable open that failed is a read, or a listing when it opened a directory, when its
// error is one the cache can see change: the path is missing, is not a directory, loops, is
// too long, exists, or is not readable by its permissions. Any other failure, such as running
// out of descriptors or a privacy denial, is logged as `!failed`.
static void record_failed_read(int dirfd, const char *path, int listing) {
  int e = errno;
  int seen = e == ENOENT || e == ENOTDIR || e == ELOOP || e == ENAMETOOLONG || e == EEXIST || e == EACCES;
  record_as(!seen ? "!failed " : listing ? "!list " : "", dirfd, path);
}

// Files the traced tree wrote are its own output. One it wrote and then removed was a
// temporary file, not an input that went missing.
static void record_open(int fd, int dirfd, const char *path, int flags) {
  if (fd < 0) {
    if ((flags & O_ACCMODE) != O_WRONLY) record_failed_read(dirfd, path, (flags & O_DIRECTORY) != 0);
    return;
  }
  if (reads(flags)) record(dirfd, path);
  if ((flags & O_ACCMODE) != O_RDONLY) record_as("!write ", dirfd, path);
}

// ---------------------------------------------------------------------------------------
// Code signature: is this a binary dyld strips DYLD_* variables for?

static int read_at(int fd, void *buf, size_t n, off_t off) { return pread(fd, buf, n, off) == (ssize_t)n; }

static cpu_type_t native_cpu(void) {
#if defined(__arm64__)
  return CPU_TYPE_ARM64;
#else
  return CPU_TYPE_X86_64;
#endif
}

// Offset of the slice the kernel would run on this machine, or -1.
static off_t slice_offset(int fd) {
  uint32_t magic;
  if (!read_at(fd, &magic, 4, 0)) return -1;
  if (magic == MH_MAGIC_64) return 0;
  if (magic != FAT_CIGAM && magic != FAT_CIGAM_64) return -1;
  uint32_t count;
  if (!read_at(fd, &count, 4, 4)) return -1;
  count = OSSwapBigToHostInt32(count);
  for (uint32_t i = 0; i < count && i < 16; i++) {
    if (magic == FAT_CIGAM) {
      struct fat_arch a;
      if (!read_at(fd, &a, sizeof a, 8 + i * sizeof a)) return -1;
      if ((cpu_type_t)OSSwapBigToHostInt32(a.cputype) == native_cpu()) return OSSwapBigToHostInt32(a.offset);
    } else {
      struct fat_arch_64 a;
      if (!read_at(fd, &a, sizeof a, 8 + i * sizeof a)) return -1;
      if ((cpu_type_t)OSSwapBigToHostInt32(a.cputype) == native_cpu()) return (off_t)OSSwapBigToHostInt64(a.offset);
    }
  }
  return -1;
}

static int has_bytes(const uint8_t *hay, size_t n, const char *needle) {
  size_t m = strlen(needle);
  for (size_t i = 0; i + m <= n; i++)
    if (memcmp(hay + i, needle, m) == 0) return 1;
  return 0;
}

// 1 when this shim cannot load into `path`. dyld strips DYLD_* for setuid/setgid, Apple
// platform and CS_RESTRICT binaries, and for the hardened runtime without the
// dyld-environment entitlement. The hardened runtime also enforces library validation
// unless disabled, and an inserted library it rejects kills the process at launch.
// Only the signature's index, CodeDirectory header and entitlements are read.
static int is_restricted(const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  if (st.st_mode & (S_ISUID | S_ISGID)) return 1;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  int restricted = 0;
  uint8_t *cmds = NULL, *ents = NULL;
  off_t base = slice_offset(fd);
  struct mach_header_64 mh;
  if (base < 0 || !read_at(fd, &mh, sizeof mh, base) || mh.magic != MH_MAGIC_64) goto done;

  cmds = malloc(mh.sizeofcmds);
  if (!cmds || !read_at(fd, cmds, mh.sizeofcmds, base + sizeof mh)) goto done;
  struct linkedit_data_command sig = {0};
  for (uint32_t i = 0, off = 0; i < mh.ncmds && off + sizeof(struct load_command) <= mh.sizeofcmds; i++) {
    struct load_command *lc = (struct load_command *)(cmds + off);
    if (lc->cmd == LC_CODE_SIGNATURE) sig = *(struct linkedit_data_command *)lc;
    off += lc->cmdsize;
  }
  if (!sig.datasize) goto done;

  off_t sb = base + sig.dataoff;
  uint8_t head[12];
  if (!read_at(fd, head, sizeof head, sb) || OSReadBigInt32(head, 0) != CSMAGIC_EMBEDDED_SIGNATURE) goto done;
  uint32_t count = OSReadBigInt32(head, 8), flags = 0;
  int platform = 0, dyld_entitled = 0, lv_disabled = 0;
  for (uint32_t i = 0; i < count && i < 32; i++) {
    uint8_t idx[8], blob[40];
    if (!read_at(fd, idx, sizeof idx, sb + 12 + i * 8)) goto done;
    uint32_t off = OSReadBigInt32(idx, 4);
    if (off >= sig.datasize || !read_at(fd, blob, 8, sb + off)) continue;
    uint32_t magic = OSReadBigInt32(blob, 0), len = OSReadBigInt32(blob, 4);
    if (magic == CSMAGIC_CODEDIRECTORY && read_at(fd, blob, sizeof blob, sb + off)) {
      flags |= OSReadBigInt32(blob, 12);
      platform |= blob[38];
    } else if (magic == CSMAGIC_EMBEDDED_ENTITLEMENTS && len <= (1 << 20) && (ents = malloc(len)) &&
               read_at(fd, ents, len, sb + off)) {
      dyld_entitled = has_bytes(ents, len, DYLD_ENTITLEMENT);
      lv_disabled = has_bytes(ents, len, DLV_ENTITLEMENT);
    }
    free(ents);
    ents = NULL;
  }
  restricted = platform || (flags & (CS_RESTRICT | CS_REQUIRE_LV)) || ((flags & CS_RUNTIME) && !(dyld_entitled && lv_disabled));
done:
  free(cmds);
  close(fd);
  return restricted;
}

// ---------------------------------------------------------------------------------------
// Re-signed copies

static int run_codesign(const char *file) {
  char *argv[] = {"/usr/bin/codesign", "-s", "-", "-f", (char *)file, NULL};
  char *envp[] = {NULL};
  pid_t pid;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
  posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
  int r = posix_spawn(&pid, argv[0], &fa, NULL, argv, envp);
  posix_spawn_file_actions_destroy(&fa);
  if (r != 0) return -1;
  int status;
  while (waitpid(pid, &status, 0) < 0)
    if (errno != EINTR) return -1;
  return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}

// Fills `out` with a traceable copy of `orig`, creating it on first use. Each copy keeps
// its original file name, because multi-call shims (xcrun's, mise's) dispatch on it, inside
// a directory keyed by inode, mtime and size, so a replaced original gets a new copy.
static int sip_copy(const char *orig, char *out, size_t n) {
  struct stat st;
  if (!g_sip_dir || stat(orig, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
  const char *base = strrchr(orig, '/');
  base = base ? base + 1 : orig;
  char dir[PATH_MAX];
  snprintf(dir, sizeof dir, "%s/%llx-%lx-%llx", g_sip_dir, (unsigned long long)st.st_ino, (long)st.st_mtime,
           (unsigned long long)st.st_size);
  snprintf(out, n, "%s/%s", dir, base);

  struct stat cs;
  if (lstat(out, &cs) == 0) return S_ISREG(cs.st_mode) && cs.st_uid == getuid() ? 0 : -1;
  if (mkdir(dir, 0700) != 0 && errno != EEXIST) return -1;
  if (lstat(dir, &cs) != 0 || !S_ISDIR(cs.st_mode) || cs.st_uid != getuid()) return -1;

  char tmp[PATH_MAX];
  snprintf(tmp, sizeof tmp, "%s/.tmp-XXXXXX", dir);
  int dst = mkstemp(tmp);
  if (dst < 0) return -1;
  int src = open(orig, O_RDONLY | O_CLOEXEC);
  int ok = src >= 0;
  char buf[1 << 16];
  ssize_t got = 0;
  while (ok && (got = read(src, buf, sizeof buf)) > 0) ok = write(dst, buf, (size_t)got) == got;
  ok = ok && got == 0 && fchmod(dst, 0700) == 0;
  if (src >= 0) close(src);
  close(dst);
  // rename is atomic, so a concurrent creator of the same copy loses harmlessly.
  if (!ok || run_codesign(tmp) != 0 || rename(tmp, out) != 0) {
    unlink(tmp);
    return -1;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------
// Exec rewrite

// Reads a `#!interp [arg]` line. The remainder after the interpreter is one argument.
static int read_shebang(const char *path, char *interp, size_t in, char *arg, size_t an) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  char buf[512];
  ssize_t got = read(fd, buf, sizeof buf - 1);
  close(fd);
  if (got < 3 || buf[0] != '#' || buf[1] != '!') return 0;
  buf[got] = 0;
  char *p = buf + 2, *end = strchr(p, '\n');
  if (!end) return 0;
  *end = 0;
  while (*p == ' ' || *p == '\t') p++;
  char *q = p;
  while (*q && *q != ' ' && *q != '\t') q++;
  snprintf(interp, in, "%.*s", (int)(q - p), p);
  while (*q == ' ' || *q == '\t') q++;
  char *t = q + strlen(q);
  while (t > q && (t[-1] == ' ' || t[-1] == '\t' || t[-1] == '\r')) *--t = 0;
  snprintf(arg, an, "%s", q);
  return interp[0] == '/';
}

static size_t argc_of(char *const argv[]) {
  size_t n = 0;
  while (argv && argv[n]) n++;
  return n;
}

// /bin/sh only starts the shell /private/var/select/sh names, so copying that shell instead
// saves a traced process per shell. argv[0] stays `sh`, which is what puts it in sh mode.
static const char *exec_source(const char *path, char *buf, size_t n) {
  if (strcmp(path, "/bin/sh") != 0) return path;
  ssize_t len = readlink("/private/var/select/sh", buf, n - 1);
  if (len <= 0 || buf[0] != '/') return path;
  buf[len] = 0;
  return buf;
}

// The kernel checks `path` when it execs it, but not when the exec is redirected to a copy,
// so a redirect asks first and fingerprints the permission it depends on.
static int executable(const char *path) {
  record_as("!probe ", AT_FDCWD, path);
  return access(path, X_OK) == 0;
}

typedef struct {
  char target[PATH_MAX];
  char interp[PATH_MAX];
  char arg[PATH_MAX];
  char **argv;
} exec_plan;

// Decides what to really exec for `path`. Returns 1 and fills `plan->target` when the exec
// is redirected to a copy; `plan->argv` is set when the argument list changes too.
static int plan_exec(const char *path, char *const argv[], exec_plan *plan) {
  plan->argv = NULL;
  char *interp = plan->interp, *arg = plan->arg, *target = plan->target;
  size_t tn = sizeof plan->target;
  if (read_shebang(path, interp, sizeof plan->interp, arg, sizeof plan->arg)) {
    record(AT_FDCWD, path);
    if (!is_restricted(interp) || !executable(path)) return 0;
    char shell[PATH_MAX];
    if (sip_copy(exec_source(interp, shell, sizeof shell), target, tn) != 0) {
      record_untraced(interp);
      return 0;
    }
    record(AT_FDCWD, interp);
    size_t argc = argc_of(argv);
    // The kernel's own shebang convention: interpreter, optional argument, script, rest.
    char **v = calloc(argc + 4, sizeof *v);
    size_t i = 0;
    v[i++] = interp;
    if (arg[0]) v[i++] = arg;
    v[i++] = (char *)path;
    for (size_t j = 1; j < argc; j++) v[i++] = argv[j];
    plan->argv = v;
    return 1;
  }
  if (!is_restricted(path) || !executable(path)) return 0;
  struct stat st;
  // A copy drops setuid, which would change what the program does, so it runs untraced.
  char shell[PATH_MAX];
  if (stat(path, &st) != 0 || (st.st_mode & (S_ISUID | S_ISGID)) ||
      sip_copy(exec_source(path, shell, sizeof shell), target, tn) != 0) {
    record_untraced(path);
    return 0;
  }
  record(AT_FDCWD, path);
  return 1;
}

// Returns envp with our variables restored when a caller passed an environment without them.
static char **carry_env(char *const envp[]) {
  size_t n = argc_of(envp);
  char **out = calloc(n + NCARRIED + 1, sizeof *out);
  memcpy(out, envp, n * sizeof *out);
  for (size_t v = 0; v < NCARRIED; v++) {
    if (!g_carried[v]) continue;
    size_t len = strlen(CARRIED_VARS[v]);
    int present = 0;
    for (size_t i = 0; i < n && !present; i++)
      present = strncmp(out[i], CARRIED_VARS[v], len) == 0 && out[i][len] == '=';
    if (!present) out[n++] = g_carried[v];
  }
  return out;
}

static int my_execve(const char *path, char *const argv[], char *const envp[]) {
  record_exec(path);
  // execvp tries each PATH candidate here, so one that fails is logged as checked too.
  record_as("!probe ", AT_FDCWD, path);
  exec_plan plan;
  int redirect = plan_exec(path, argv, &plan);
  char **env = carry_env(envp);
  int r = execve(redirect ? plan.target : path, plan.argv ? plan.argv : argv, env);
  int saved = errno;
  free(env);
  free(plan.argv);
  errno = saved;
  return r;
}

static int spawn_resolved(pid_t *pid, const char *path, const posix_spawn_file_actions_t *fa,
                          const posix_spawnattr_t *attr, char *const argv[], char *const envp[]) {
  exec_plan plan;
  int redirect = plan_exec(path, argv, &plan);
  char **env = carry_env(envp);
  int r = posix_spawn(pid, redirect ? plan.target : path, fa, attr, plan.argv ? plan.argv : argv, env);
  free(env);
  free(plan.argv);
  return r;
}

static int my_posix_spawn(pid_t *pid, const char *path, const posix_spawn_file_actions_t *fa,
                          const posix_spawnattr_t *attr, char *const argv[], char *const envp[]) {
  record_exec(path);
  record_as("!probe ", AT_FDCWD, path);
  return spawn_resolved(pid, path, fa, attr, argv, envp);
}

// posix_spawnp reaches posix_spawn inside libsystem_kernel, where interposing does not
// apply, so its PATH search is repeated here, following libc's posix_spawnp, and each
// candidate goes through the same path. Each is logged as checked, so a tool added earlier on
// PATH is a change.
static int spawnp_resolved(pid_t *pid, const char *file, const posix_spawn_file_actions_t *fa,
                           const posix_spawnattr_t *attr, char *const argv[], char *const envp[]) {
  char buf[PATH_MAX];
  const char *bp = file, *op = NULL;
  int searching = !strchr(file, '/');
  if (searching) {
    if (!*file) return ENOENT;
    op = getenv("PATH");
    if (!op) op = _PATH_DEFPATH;
    bp = buf;
  }
  size_t ln = strlen(file);
  int eacces = 0;
  for (;;) {
    if (searching) {
      if (!op) return eacces ? EACCES : ENOENT;
      const char *np = strchr(op, ':');
      if (!np) np = op + strlen(op);
      // An empty entry, including a leading or trailing `:`, is the current directory.
      const char *dir = np == op ? "." : op;
      size_t lp = np == op ? 1 : (size_t)(np - op);
      op = *np ? np + 1 : NULL;
      if (lp + ln + 2 > sizeof buf) return ENAMETOOLONG;
      memcpy(buf, dir, lp);
      buf[lp] = '/';
      memcpy(buf + lp + 1, file, ln + 1);
    }
    record_as("!probe ", AT_FDCWD, bp);
    int err = spawn_resolved(pid, bp, fa, attr, argv, envp);
    struct stat sb;
    switch (err) {
      case 0:
      case E2BIG:
      case ENOMEM:
      case ETXTBSY:
        return err;
      case ELOOP:
      case ENAMETOOLONG:
      case ENOENT:
      case ENOTDIR:
        break;
      case ENOEXEC: {
        size_t argc = argc_of(argv);
        char **sh = calloc(argc + 2 > 3 ? argc + 2 : 3, sizeof *sh);
        if (!sh) return err;
        sh[0] = argc ? argv[0] : "sh";
        sh[1] = (char *)bp;
        if (argc) memcpy(sh + 2, argv + 1, argc * sizeof *sh);
        err = spawn_resolved(pid, _PATH_BSHELL, fa, attr, sh, envp);
        free(sh);
        return err;
      }
      default:
        // EACCES may be a directory or a non-executable file the search skips.
        if (stat(bp, &sb) != 0) break;
        if (err != EACCES) return err;
        eacces = 1;
    }
    if (!searching) return err;
  }
}

static int my_posix_spawnp(pid_t *pid, const char *file, const posix_spawn_file_actions_t *fa,
                           const posix_spawnattr_t *attr, char *const argv[], char *const envp[]) {
  record_exec(file);
  return spawnp_resolved(pid, file, fa, attr, argv, envp);
}

// ---------------------------------------------------------------------------------------
// Opens

static int my_open(const char *path, int flags, ...) {
  int mode = 0;
  if (flags & O_CREAT) {
    va_list ap;
    va_start(ap, flags);
    mode = va_arg(ap, int);
    va_end(ap);
  }
  flush_before_opening(path);
  int fd = open(path, flags, mode);
  record_open(fd, AT_FDCWD, path, flags);
  return fd;
}

static int my_openat(int dirfd, const char *path, int flags, ...) {
  int mode = 0;
  if (flags & O_CREAT) {
    va_list ap;
    va_start(ap, flags);
    mode = va_arg(ap, int);
    va_end(ap);
  }
  int fd = openat(dirfd, path, flags, mode);
  record_open(fd, dirfd, path, flags);
  return fd;
}

static FILE *my_fopen(const char *path, const char *mode) {
  FILE *f = fopen(path, mode);
  if (!f && mode && (mode[0] == 'r' || strchr(mode, '+'))) record_failed_read(AT_FDCWD, path, 0);
  if (f && mode && (mode[0] == 'r' || strchr(mode, '+'))) record(AT_FDCWD, path);
  if (f && mode && (mode[0] != 'r' || strchr(mode, '+'))) record_as("!write ", AT_FDCWD, path);
  return f;
}

// libc opens the directory for opendir and scandir inside its own image, past `my_open`, so a
// listing refused at the open is logged here. One that opens is logged as its entries are read.
static DIR *my_opendir(const char *path) {
  DIR *d = opendir(path);
  if (!d) record_failed_read(AT_FDCWD, path, 1);
  return d;
}

static int my_scandir(const char *path, struct dirent ***out, int (*select)(const struct dirent *),
                      int (*compare)(const struct dirent **, const struct dirent **)) {
  int n = scandir(path, out, select, compare);
  if (n < 0) record_failed_read(AT_FDCWD, path, 1);
  return n;
}

// ---------------------------------------------------------------------------------------
// Existence checks, logged whatever they found. An empty path asks about the fd itself.

static void record_probe(int dirfd, const char *path) {
  if (path && *path) record_as("!probe ", dirfd, path);
}

static int my_stat(const char *path, struct stat *st) {
  record_probe(AT_FDCWD, path);
  return stat(path, st);
}

static int my_lstat(const char *path, struct stat *st) {
  record_probe(AT_FDCWD, path);
  return lstat(path, st);
}

static int my_fstatat(int dirfd, const char *path, struct stat *st, int flags) {
  record_probe(dirfd, path);
  return fstatat(dirfd, path, st, flags);
}

static int my_access(const char *path, int mode) {
  record_probe(AT_FDCWD, path);
  return access(path, mode);
}

static int my_faccessat(int dirfd, const char *path, int mode, int flags) {
  record_probe(dirfd, path);
  return faccessat(dirfd, path, mode, flags);
}

static int my_getattrlist(const char *path, void *attrs, void *buf, size_t n, unsigned int opts) {
  record_probe(AT_FDCWD, path);
  return getattrlist(path, attrs, buf, n, opts);
}

// `require` resolves a symlink by reading it, which says where it points but not that the
// target changed.
static ssize_t my_readlink(const char *path, char *buf, size_t n) {
  record_probe(AT_FDCWD, path);
  return readlink(path, buf, n);
}

static ssize_t my_readlinkat(int dirfd, const char *path, char *buf, size_t n) {
  record_probe(dirfd, path);
  return readlinkat(dirfd, path, buf, n);
}

// ---------------------------------------------------------------------------------------
// Renames. The target is a file the tree wrote.

static int renamed(int r, int dirfd, const char *to) {
  if (r == 0) record_as("!write ", dirfd, to);
  return r;
}

static int my_rename(const char *from, const char *to) { return renamed(rename(from, to), AT_FDCWD, to); }

static int my_renameat(int fd, const char *from, int to_fd, const char *to) {
  return renamed(renameat(fd, from, to_fd, to), to_fd, to);
}

static int my_renamex_np(const char *from, const char *to, unsigned int flags) {
  return renamed(renamex_np(from, to, flags), AT_FDCWD, to);
}

static int my_renameatx_np(int fd, const char *from, int to_fd, const char *to, unsigned int flags) {
  return renamed(renameatx_np(fd, from, to_fd, to, flags), to_fd, to);
}

// ---------------------------------------------------------------------------------------
// Directory listings. readdir, scandir and fts all read entries through __getdirentries64,
// which libsystem_c imports from libsystem_kernel, so interposing it covers them.

extern ssize_t __getdirentries64(int fd, void *buf, size_t n, off_t *basep);

static ssize_t my_getdirentries64(int fd, void *buf, size_t n, off_t *basep) {
  ssize_t r = __getdirentries64(fd, buf, n, basep);
  if (r > 0) record_listing(fd);
  return r;
}

static int my_getattrlistbulk(int fd, struct attrlist *attrs, void *buf, size_t n, uint64_t opts) {
  int r = getattrlistbulk(fd, attrs, buf, n, opts);
  if (r > 0) record_listing(fd);
  return r;
}

// ---------------------------------------------------------------------------------------
// Setup

// The copy directory is trusted only if it is still ours and owner-only: anything that can
// write there chooses what traced processes run.
static const char *validated_sip_dir(const char *dir) {
  struct stat st;
  if (!dir || dir[0] != '/' || lstat(dir, &st) != 0) return NULL;
  return S_ISDIR(st.st_mode) && st.st_uid == getuid() && !(st.st_mode & 077) ? dir : NULL;
}

__attribute__((constructor)) static void init(void) {
  for (size_t v = 0; v < NCARRIED; v++) {
    const char *val = getenv(CARRIED_VARS[v]);
    if (!val) continue;
    size_t len = strlen(CARRIED_VARS[v]) + strlen(val) + 2;
    g_carried[v] = malloc(len);
    snprintf(g_carried[v], len, "%s=%s", CARRIED_VARS[v], val);
  }
  const char *out = getenv("FSTRACE_OUT");
  if (out) {
    int fd = open(out, O_RDWR | O_APPEND | O_CLOEXEC);
    if (fd >= 0) {
      int high = fcntl(fd, F_DUPFD_CLOEXEC, 1000);
      if (high >= 0) {
        close(fd);
        fd = high;
      }
      g_log = fd;
      map_calls();
      if (getenv("FSTRACE_BUFFER")) {
        g_buffer.log = strdup(out);
        g_buffer.owner = g_buffer.log ? getpid() : 0;
      }
    }
  }
  unsetenv("FSTRACE_BUFFER");
  g_sip_dir = validated_sip_dir(getenv("FSTRACE_SIP_DIR"));

  char exe[PATH_MAX];
  uint32_t size = sizeof exe;
  size_t dlen = g_sip_dir ? strlen(g_sip_dir) : 0;
  // A copy's own path is not an input; plan_exec already recorded the original.
  if (_NSGetExecutablePath(exe, &size) == 0 && !(dlen && strncmp(exe, g_sip_dir, dlen) == 0))
    record(AT_FDCWD, exe);
}

__attribute__((destructor)) static void flush_at_exit(void) { flush_before_opening(g_buffer.log); }

typedef struct {
  const void *replacement;
  const void *original;
} interpose_t;

__attribute__((used, section("__DATA,__interpose"))) static const interpose_t interposers[] = {
    {(const void *)my_open, (const void *)open},
    {(const void *)my_openat, (const void *)openat},
    {(const void *)my_fopen, (const void *)fopen},
    {(const void *)my_opendir, (const void *)opendir},
    {(const void *)my_scandir, (const void *)scandir},
    {(const void *)my_execve, (const void *)execve},
    {(const void *)my_posix_spawn, (const void *)posix_spawn},
    {(const void *)my_posix_spawnp, (const void *)posix_spawnp},
    {(const void *)my_getdirentries64, (const void *)__getdirentries64},
    {(const void *)my_getattrlistbulk, (const void *)getattrlistbulk},
    {(const void *)my_stat, (const void *)stat},
    {(const void *)my_lstat, (const void *)lstat},
    {(const void *)my_fstatat, (const void *)fstatat},
    {(const void *)my_access, (const void *)access},
    {(const void *)my_faccessat, (const void *)faccessat},
    {(const void *)my_getattrlist, (const void *)getattrlist},
    {(const void *)my_readlink, (const void *)readlink},
    {(const void *)my_readlinkat, (const void *)readlinkat},
    {(const void *)my_rename, (const void *)rename},
    {(const void *)my_renameat, (const void *)renameat},
    {(const void *)my_renamex_np, (const void *)renamex_np},
    {(const void *)my_renameatx_np, (const void *)renameatx_np},
};
