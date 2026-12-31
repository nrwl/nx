// Loaded into every process in the traced tree. Rebinds import-table entries for ntdll's
// file opens, renames, attribute and directory queries and for the CreateProcess family,
// records read-opens of files, including ones that failed, writes, existence checks
// and directory listings to %FSTRACE_OUT%, and injects itself into child processes.
#include "fstrace.h"
#include <winternl.h>
#include <psapi.h>

#ifndef FILE_DIRECTORY_FILE
#define FILE_DIRECTORY_FILE 0x00000001
#endif
#ifndef STATUS_OBJECT_NAME_NOT_FOUND
#define STATUS_OBJECT_NAME_NOT_FOUND ((NTSTATUS)0xC0000034L)
#endif
#ifndef STATUS_OBJECT_PATH_NOT_FOUND
#define STATUS_OBJECT_PATH_NOT_FOUND ((NTSTATUS)0xC000003AL)
#endif
#ifndef STATUS_NO_SUCH_FILE
#define STATUS_NO_SUCH_FILE ((NTSTATUS)0xC000000FL)
#endif
#ifndef STATUS_ACCESS_DENIED
#define STATUS_ACCESS_DENIED ((NTSTATUS)0xC0000022L)
#endif
#ifndef STATUS_SHARING_VIOLATION
#define STATUS_SHARING_VIOLATION ((NTSTATUS)0xC0000043L)
#endif
#define READS (FILE_READ_DATA | FILE_EXECUTE | GENERIC_READ | GENERIC_EXECUTE | GENERIC_ALL | MAXIMUM_ALLOWED)
#define WRITES_DATA (FILE_WRITE_DATA | FILE_APPEND_DATA | GENERIC_WRITE | GENERIC_ALL)
// FileRenameInformation and FileRenameInformationEx, which winternl.h leaves out.
#define RENAME_INFO ((FILE_INFORMATION_CLASS)10)
#define RENAME_INFO_EX ((FILE_INFORMATION_CLASS)65)
#define WRITES                                                                                                   \
  (FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA | DELETE | WRITE_DAC | WRITE_OWNER | \
   GENERIC_WRITE)

typedef NTSTATUS(NTAPI *PFN_NtCreateFile)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
                                          PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
typedef NTSTATUS(NTAPI *PFN_NtOpenFile)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, ULONG, ULONG);
typedef NTSTATUS(NTAPI *PFN_LdrLoadDll)(PWSTR, PULONG, PUNICODE_STRING, PVOID *);
typedef NTSTATUS(NTAPI *PFN_NtSetInformationFile)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
typedef NTSTATUS(NTAPI *PFN_NtQueryDirectoryFile)(HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG,
                                                  FILE_INFORMATION_CLASS, BOOLEAN, PUNICODE_STRING, BOOLEAN);
typedef NTSTATUS(NTAPI *PFN_NtQueryDirectoryFileEx)(HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG,
                                                    FILE_INFORMATION_CLASS, ULONG, PUNICODE_STRING);
typedef NTSTATUS(NTAPI *PFN_NtQueryAttributesFile)(POBJECT_ATTRIBUTES, PVOID);
typedef NTSTATUS(NTAPI *PFN_NtQueryInformationByName)(POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PVOID, ULONG,
                                                      FILE_INFORMATION_CLASS);
typedef FARPROC(WINAPI *PFN_GetProcAddress)(HMODULE, LPCSTR);
typedef BOOL(WINAPI *PFN_CreateProcessA)(LPCSTR, LPSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES, BOOL, DWORD,
                                         LPVOID, LPCSTR, LPSTARTUPINFOA, LPPROCESS_INFORMATION);
typedef BOOL(WINAPI *PFN_CreateProcessAsUserW)(HANDLE, LPCWSTR, LPWSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES,
                                               BOOL, DWORD, LPVOID, LPCWSTR, LPSTARTUPINFOW, LPPROCESS_INFORMATION);
typedef BOOL(WINAPI *PFN_CreateProcessAsUserA)(HANDLE, LPCSTR, LPSTR, LPSECURITY_ATTRIBUTES, LPSECURITY_ATTRIBUTES,
                                               BOOL, DWORD, LPVOID, LPCSTR, LPSTARTUPINFOA, LPPROCESS_INFORMATION);

static PFN_NtCreateFile Real_NtCreateFile;
static PFN_NtOpenFile Real_NtOpenFile;
static PFN_LdrLoadDll Real_LdrLoadDll;
static PFN_NtSetInformationFile Real_NtSetInformationFile;
static PFN_CreateProcessW Real_CreateProcessW;
static PFN_NtQueryDirectoryFile Real_NtQueryDirectoryFile;
static PFN_NtQueryDirectoryFileEx Real_NtQueryDirectoryFileEx;
static PFN_NtQueryAttributesFile Real_NtQueryAttributesFile;
static PFN_NtQueryAttributesFile Real_NtQueryFullAttributesFile;
static PFN_NtQueryInformationByName Real_NtQueryInformationByName;
static PFN_GetProcAddress Real_GetProcAddress;
static PFN_CreateProcessA Real_CreateProcessA;
static PFN_CreateProcessAsUserW Real_CreateProcessAsUserW;
static PFN_CreateProcessAsUserA Real_CreateProcessAsUserA;
static HANDLE g_log = INVALID_HANDLE_VALUE;
static WCHAR g_out[MAX_PATH];
static DWORD g_out_len;
static HMODULE g_self;
static WCHAR g_dll[MAX_PATH];
static __declspec(thread) int t_busy;

// The log starts with `!calls: <8 digits>`, which the worker rewrites once a call's `!begin`
// is in the log. It is read rather than mapped, because Windows will not delete a mapped file.
static const char CALLS_LABEL[] = "!calls: ";
#define CALLS_LABEL_LEN (sizeof CALLS_LABEL - 1)
static BOOL g_counted;

// Hashes of the lines this process logged. The host credits a line to the calls open when it
// was written, so a line is skipped only while the call count it was logged under stands.
#define SEEN_SLOTS (1 << 15)
#define SEEN_PROBES 8
static volatile ULONGLONG g_seen[SEEN_SLOTS];

static BOOL read_log(DWORD offset, void *buf, DWORD n) {
  OVERLAPPED at = {0};
  at.Offset = offset;
  DWORD got;
  return ReadFile(g_log, buf, n, &got, &at) && got == n;
}

// Appends a complete line unless this process already logged it during the current call. The
// line is remembered only once written, so racing threads can repeat it but not lose it.
static void write_once(const char *line, DWORD n) {
  DWORD written;
  ULONGLONG calls;
  if (!g_counted || !read_log(CALLS_LABEL_LEN, &calls, sizeof calls)) {
    WriteFile(g_log, line, n, &written, NULL);
    return;
  }
  ULONGLONG key = 0xcbf29ce484222325ull ^ calls;
  for (DWORD i = 0; i < n; i++) key = (key ^ (BYTE)line[i]) * 0x100000001b3ull;
  key ^= key >> 32;
  if (!key) key = 1;
  volatile ULONGLONG *slot = &g_seen[key % SEEN_SLOTS];
  for (size_t i = 0; i < SEEN_PROBES; i++) {
    volatile ULONGLONG *at = &g_seen[(key + i) % SEEN_SLOTS];
    ULONGLONG seen = *at;
    if (seen == key) return;
    if (!seen) {
      slot = at;
      break;
    }
  }
  if (WriteFile(g_log, line, n, &written, NULL) && written == n) *slot = key;
}

static const char UNRECORDABLE[] = "!untraced a path the log cannot hold\n";
// Per thread, not on the stack: a hooked open can run on a native addon's small-stack thread.
static __declspec(thread) WCHAR t_wbuf[4096];
static __declspec(thread) char t_out[4096 * 3 + 16];

static void write_unrecordable(void) {
  write_once(UNRECORDABLE, sizeof UNRECORDABLE - 1);
}

// Writes `<prefix><lead><p>`. A path that does not fit is reported untraced, so it is never
// fingerprinted under the wrong name.
static void write_line(const char *prefix, const char *lead, const WCHAR *p, DWORD n) {
  char *out = t_out;
  size_t plen = strlen(prefix);
  size_t llen = strlen(lead);
  memcpy(out, prefix, plen);
  memcpy(out + plen, lead, llen);
  plen += llen;
  int len = WideCharToMultiByte(CP_UTF8, 0, p, n, out + plen, (int)(sizeof t_out - plen - 1), NULL, NULL);
  if (len <= 0) {
    write_unrecordable();
    return;
  }
  len += (int)plen;
  out[len++] = '\n';
  write_once(out, (DWORD)len);
}

// Writes a name in either namespace's form, `\\?\` or `\??\`, followed by `C:\…` or
// `UNC\server\share\…`, as `C:\…` or `\\server\share\…`. Anything else has no DOS path.
static void write_prefixed(const char *prefix, const WCHAR *p, DWORD n) {
  if (n > 8 && _wcsnicmp(p + 4, L"UNC\\", 4) == 0)
    write_line(prefix, "\\\\", p + 8, n - 8);
  else if (n > 6 && p[5] == L':')
    write_line(prefix, "", p + 4, n - 4);
  else
    write_unrecordable();
}

// Writes `<prefix><path>` for a name that was not opened, so there is no handle to ask.
static void write_name(const char *prefix, POBJECT_ATTRIBUTES oa) {
  UNICODE_STRING *name = oa ? oa->ObjectName : NULL;
  if (!name || !name->Buffer) {
    write_unrecordable();
    return;
  }
  DWORD len = name->Length / sizeof(WCHAR);
  if (!oa->RootDirectory) {
    if (len > 4 && wcsncmp(name->Buffer, L"\\??\\", 4) == 0)
      write_prefixed(prefix, name->Buffer, len);
    else
      write_unrecordable();
    return;
  }
  WCHAR *wbuf = t_wbuf;
  DWORD n = GetFinalPathNameByHandleW(oa->RootDirectory, wbuf, 4096, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (n == 0 || n + 1 + len >= 4096) {
    write_unrecordable();
    return;
  }
  wbuf[n++] = L'\\';
  memcpy(wbuf + n, name->Buffer, len * sizeof(WCHAR));
  write_prefixed(prefix, wbuf, n + len);
}

// Writes `<prefix><path>` for an open handle. Absolute DOS paths in `oa` are used as given;
// anything else asks the kernel.
static void write_path(const char *prefix, HANDLE h, POBJECT_ATTRIBUTES oa) {
  UNICODE_STRING *name = oa ? oa->ObjectName : NULL;
  if (name && !oa->RootDirectory && name->Length >= 14 && wcsncmp(name->Buffer, L"\\??\\", 4) == 0 &&
      name->Buffer[5] == L':') {
    write_line(prefix, "", name->Buffer + 4, name->Length / sizeof(WCHAR) - 4);
    return;
  }
  WCHAR *wbuf = t_wbuf;
  DWORD n = GetFinalPathNameByHandleW(h, wbuf, 4096, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  // Pipes, consoles and devices have no DOS path and are not inputs. A file on a volume
  // without a drive letter has none either, and is an input that cannot be recorded.
  if (n == 0) {
    if (GetFileType(h) == FILE_TYPE_DISK) write_unrecordable();
    return;
  }
  if (n >= 4096) {
    write_unrecordable();
    return;
  }
  write_prefixed(prefix, wbuf, n);
}

static void record(HANDLE h, POBJECT_ATTRIBUTES oa) {
  FILE_STANDARD_INFO info;
  if (GetFileInformationByHandleEx(h, FileStandardInfo, &info, sizeof info) && info.Directory) return;
  write_path("", h, oa);
}

// Writes `<prefix><app or command line>`, or `<prefix>?` when it does not fit, so the
// record itself is never lost.
static void record_command(const char *prefix, LPCWSTR app, LPWSTR cmd) {
  if (g_log == INVALID_HANDLE_VALUE) return;
  const WCHAR *what = app ? app : cmd ? cmd : L"?";
  char out[4100];
  size_t plen = strlen(prefix);
  memcpy(out, prefix, plen);
  int len = WideCharToMultiByte(CP_UTF8, 0, what, -1, out + plen, (int)(sizeof out - plen - 1), NULL, NULL);
  if (len <= 1) {
    out[plen] = '?';
    len = 2;
  }
  len += (int)plen - 1;
  // A label, not a path: a line break in a command line must not split the record.
  for (int i = (int)plen; i < len; i++)
    if (out[i] == '\n' || out[i] == '\r') out[i] = '?';
  out[len++] = '\n';
  DWORD written;
  WriteFile(g_log, out, len, &written, NULL);
}

static __declspec(thread) WCHAR t_cmd[4096];

static void record_command_a(const char *prefix, LPCSTR app, LPSTR cmd) {
  const char *what = app ? app : cmd;
  if (what && MultiByteToWideChar(CP_ACP, 0, what, -1, t_cmd, 4096) > 0)
    record_command(prefix, t_cmd, NULL);
  else
    record_command(prefix, NULL, NULL);
}

// Marks a child whose subtree is not traced, so a consumer can distrust the read list.
static void record_untraced(LPCWSTR app, LPWSTR cmd) { record_command("!untraced ", app, cmd); }

// An open that found nothing, or that the file's permissions refused, is a read, or a listing
// for a directory: the path appearing or becoming readable later changes what the run would
// see. A read refused because another process holds the file depends on nothing the cache
// sees, so it is logged as `!failed`. An open that asks for neither reading nor writing only
// checks what is there. A file opened to change its contents is one the tree wrote, whether
// or not it was also read.
static void maybe_record(NTSTATUS s, HANDLE *h, ACCESS_MASK access, POBJECT_ATTRIBUTES oa, ULONG opts) {
  int missing = s == STATUS_OBJECT_NAME_NOT_FOUND || s == STATUS_OBJECT_PATH_NOT_FOUND || s == STATUS_ACCESS_DENIED;
  int probe = !(access & (READS | WRITES));
  int reads = !probe && (access & READS) && (missing || !(opts & FILE_DIRECTORY_FILE));
  int wrote = NT_SUCCESS(s) && (access & WRITES_DATA) && !(opts & FILE_DIRECTORY_FILE);
  int failed = s == STATUS_SHARING_VIOLATION && !probe && (access & READS);
  if (!(NT_SUCCESS(s) || missing || failed) || !(probe || reads || wrote || failed) ||
      g_log == INVALID_HANDLE_VALUE || t_busy)
    return;
  t_busy = 1;
  DWORD err = GetLastError();
  if (failed)
    write_name("!failed ", oa);
  else if (missing)
    write_name(probe ? "!probe " : (opts & FILE_DIRECTORY_FILE) ? "!list " : "", oa);
  else if (probe)
    write_path("!probe ", *h, oa);
  else if (reads)
    record(*h, oa);
  if (wrote) write_path("!write ", *h, oa);
  SetLastError(err);
  t_busy = 0;
}

// A renamed handle names its new path, which the tree wrote.
static NTSTATUS NTAPI My_NtSetInformationFile(HANDLE h, PIO_STATUS_BLOCK io, PVOID info, ULONG len,
                                              FILE_INFORMATION_CLASS cls) {
  NTSTATUS s = Real_NtSetInformationFile(h, io, info, len, cls);
  if (NT_SUCCESS(s) && (cls == RENAME_INFO || cls == RENAME_INFO_EX) &&
      g_log != INVALID_HANDLE_VALUE && !t_busy) {
    t_busy = 1;
    DWORD err = GetLastError();
    write_path("!write ", h, NULL);
    SetLastError(err);
    t_busy = 0;
  }
  return s;
}

static void record_probe(POBJECT_ATTRIBUTES oa) {
  if (g_log == INVALID_HANDLE_VALUE || t_busy) return;
  t_busy = 1;
  DWORD err = GetLastError();
  write_name("!probe ", oa);
  SetLastError(err);
  t_busy = 0;
}

// A query whose name matched nothing, as FindFirstFile on a missing path makes, still
// depends on the directory's entries.
static void maybe_record_listing(NTSTATUS s, HANDLE dir) {
  if (!(NT_SUCCESS(s) || s == STATUS_NO_SUCH_FILE) || g_log == INVALID_HANDLE_VALUE || t_busy) return;
  t_busy = 1;
  DWORD err = GetLastError();
  write_path("!list ", dir, NULL);
  SetLastError(err);
  t_busy = 0;
}

static NTSTATUS NTAPI My_NtCreateFile(PHANDLE h, ACCESS_MASK access, POBJECT_ATTRIBUTES oa, PIO_STATUS_BLOCK io,
                                      PLARGE_INTEGER size, ULONG attrs, ULONG share, ULONG disp, ULONG opts,
                                      PVOID ea, ULONG ealen) {
  NTSTATUS s = Real_NtCreateFile(h, access, oa, io, size, attrs, share, disp, opts, ea, ealen);
  maybe_record(s, h, access, oa, opts);
  return s;
}

static NTSTATUS NTAPI My_NtOpenFile(PHANDLE h, ACCESS_MASK access, POBJECT_ATTRIBUTES oa, PIO_STATUS_BLOCK io,
                                    ULONG share, ULONG opts) {
  NTSTATUS s = Real_NtOpenFile(h, access, oa, io, share, opts);
  maybe_record(s, h, access, oa, opts);
  return s;
}

static NTSTATUS NTAPI My_NtQueryAttributesFile(POBJECT_ATTRIBUTES oa, PVOID info) {
  record_probe(oa);
  return Real_NtQueryAttributesFile(oa, info);
}

static NTSTATUS NTAPI My_NtQueryFullAttributesFile(POBJECT_ATTRIBUTES oa, PVOID info) {
  record_probe(oa);
  return Real_NtQueryFullAttributesFile(oa, info);
}

static NTSTATUS NTAPI My_NtQueryInformationByName(POBJECT_ATTRIBUTES oa, PIO_STATUS_BLOCK io, PVOID buf, ULONG len,
                                                  FILE_INFORMATION_CLASS cls) {
  record_probe(oa);
  return Real_NtQueryInformationByName(oa, io, buf, len, cls);
}

static NTSTATUS NTAPI My_NtQueryDirectoryFile(HANDLE h, HANDLE ev, PVOID apc, PVOID ctx, PIO_STATUS_BLOCK io,
                                              PVOID buf, ULONG len, FILE_INFORMATION_CLASS cls, BOOLEAN single,
                                              PUNICODE_STRING mask, BOOLEAN restart) {
  NTSTATUS s = Real_NtQueryDirectoryFile(h, ev, apc, ctx, io, buf, len, cls, single, mask, restart);
  maybe_record_listing(s, h);
  return s;
}

static NTSTATUS NTAPI My_NtQueryDirectoryFileEx(HANDLE h, HANDLE ev, PVOID apc, PVOID ctx, PIO_STATUS_BLOCK io,
                                                PVOID buf, ULONG len, FILE_INFORMATION_CLASS cls, ULONG flags,
                                                PUNICODE_STRING mask) {
  NTSTATUS s = Real_NtQueryDirectoryFileEx(h, ev, apc, ctx, io, buf, len, cls, flags, mask);
  maybe_record_listing(s, h);
  return s;
}

// Length of an environment block up to, not including, its final terminator.
static size_t env_block_len(const WCHAR *env) {
  const WCHAR *p = env;
  while (*p) p += wcslen(p) + 1;
  return p - env;
}

static size_t env_block_len_a(const char *env) {
  const char *p = env;
  while (*p) p += strlen(p) + 1;
  return p - env;
}

static BOOL env_block_has(const WCHAR *env, const WCHAR *name) {
  size_t n = wcslen(name);
  for (const WCHAR *p = env; *p; p += wcslen(p) + 1)
    if (_wcsnicmp(p, name, n) == 0 && p[n] == L'=') return TRUE;
  return FALSE;
}

// A child's tracer opens the log named by its own FSTRACE_OUT, which its environment may
// lack. Sets `*carried` to a Unicode copy of that environment with it added, or to NULL when
// it can be used as is. FALSE when the child would trace into no log.
static BOOL carry_env(LPVOID env, DWORD flags, WCHAR **carried) {
  static const WCHAR var[] = L"FSTRACE_OUT=";
  const size_t var_len = (sizeof var / sizeof var[0]) - 1;
  *carried = NULL;
  if (g_log == INVALID_HANDLE_VALUE) return TRUE;

  HANDLE heap = GetProcessHeap();
  WCHAR *inherited = NULL;
  WCHAR *wide = NULL;
  const WCHAR *src;
  size_t len;
  if (!env) {
    if (GetEnvironmentVariableW(L"FSTRACE_OUT", NULL, 0)) return TRUE;
    inherited = GetEnvironmentStringsW();
    if (!inherited) return FALSE;
    src = inherited;
    len = env_block_len(src);
  } else if (flags & CREATE_UNICODE_ENVIRONMENT) {
    src = env;
    len = env_block_len(src);
  } else {
    size_t a_len = env_block_len_a(env);
    int n = a_len ? MultiByteToWideChar(CP_ACP, 0, env, (int)a_len, NULL, 0) : 0;
    if (a_len && n <= 0) return FALSE;
    wide = HeapAlloc(heap, 0, ((size_t)n + 1) * sizeof(WCHAR));
    if (!wide) return FALSE;
    if (n) MultiByteToWideChar(CP_ACP, 0, env, (int)a_len, wide, n);
    wide[n] = 0;
    src = wide;
    len = n;
  }
  WCHAR *block = NULL;
  BOOL ok = env_block_has(src, L"FSTRACE_OUT");
  if (!ok) {
    size_t total = len + var_len + g_out_len + 2;
    block = HeapAlloc(heap, 0, total * sizeof(WCHAR));
    if (block) {
      memcpy(block, src, len * sizeof(WCHAR));
      memcpy(block + len, var, var_len * sizeof(WCHAR));
      memcpy(block + len + var_len, g_out, g_out_len * sizeof(WCHAR));
      block[total - 2] = 0;
      block[total - 1] = 0;
      ok = TRUE;
    }
  }
  if (inherited) FreeEnvironmentStringsW(inherited);
  if (wide) HeapFree(heap, 0, wide);
  *carried = block;
  return ok;
}

// Every CreateProcess hook records the child with `!exec`, because the child's environment
// reads go through no hook and the plugin call counts as reading all of it. The child starts
// suspended so the tracer is loaded before it runs.
static DWORD child_flags(DWORD flags, const WCHAR *carried) {
  return flags | CREATE_SUSPENDED | (carried ? CREATE_UNICODE_ENVIRONMENT : 0);
}

// Frees the carried environment, keeping CreateProcess's error for the caller.
static BOOL created(BOOL ok, WCHAR *carried) {
  DWORD err = GetLastError();
  if (carried) HeapFree(GetProcessHeap(), 0, carried);
  SetLastError(err);
  return ok;
}

static BOOL injected(BOOL logged, LPPROCESS_INFORMATION pi) {
  return logged && fstrace_inject(pi->hProcess, pi->hThread, g_dll, Real_CreateProcessW);
}

static void resume_child(DWORD flags, LPPROCESS_INFORMATION pi) {
  if (!(flags & CREATE_SUSPENDED)) ResumeThread(pi->hThread);
}

static BOOL WINAPI My_CreateProcessW(LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                     BOOL inherit, DWORD flags, LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si,
                                     LPPROCESS_INFORMATION pi) {
  record_command("!exec ", app, cmd);
  WCHAR *carried;
  BOOL logged = carry_env(env, flags, &carried);
  BOOL ok = Real_CreateProcessW(app, cmd, pa, ta, inherit, child_flags(flags, carried), carried ? carried : env,
                                cwd, si, pi);
  if (!created(ok, carried)) return FALSE;
  if (!injected(logged, pi)) record_untraced(app, cmd);
  resume_child(flags, pi);
  return TRUE;
}

static BOOL WINAPI My_CreateProcessA(LPCSTR app, LPSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                     BOOL inherit, DWORD flags, LPVOID env, LPCSTR cwd, LPSTARTUPINFOA si,
                                     LPPROCESS_INFORMATION pi) {
  record_command_a("!exec ", app, cmd);
  WCHAR *carried;
  BOOL logged = carry_env(env, flags, &carried);
  BOOL ok = Real_CreateProcessA(app, cmd, pa, ta, inherit, child_flags(flags, carried), carried ? carried : env,
                                cwd, si, pi);
  if (!created(ok, carried)) return FALSE;
  if (!injected(logged, pi)) record_command_a("!untraced ", app, cmd);
  resume_child(flags, pi);
  return TRUE;
}

static BOOL WINAPI My_CreateProcessAsUserW(HANDLE token, LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa,
                                           LPSECURITY_ATTRIBUTES ta, BOOL inherit, DWORD flags, LPVOID env,
                                           LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi) {
  record_command("!exec ", app, cmd);
  WCHAR *carried;
  BOOL logged = carry_env(env, flags, &carried);
  BOOL ok = Real_CreateProcessAsUserW(token, app, cmd, pa, ta, inherit, child_flags(flags, carried),
                                      carried ? carried : env, cwd, si, pi);
  if (!created(ok, carried)) return FALSE;
  if (!injected(logged, pi)) record_untraced(app, cmd);
  resume_child(flags, pi);
  return TRUE;
}

static BOOL WINAPI My_CreateProcessAsUserA(HANDLE token, LPCSTR app, LPSTR cmd, LPSECURITY_ATTRIBUTES pa,
                                           LPSECURITY_ATTRIBUTES ta, BOOL inherit, DWORD flags, LPVOID env,
                                           LPCSTR cwd, LPSTARTUPINFOA si, LPPROCESS_INFORMATION pi) {
  record_command_a("!exec ", app, cmd);
  WCHAR *carried;
  BOOL logged = carry_env(env, flags, &carried);
  BOOL ok = Real_CreateProcessAsUserA(token, app, cmd, pa, ta, inherit, child_flags(flags, carried),
                                      carried ? carried : env, cwd, si, pi);
  if (!created(ok, carried)) return FALSE;
  if (!injected(logged, pi)) record_command_a("!untraced ", app, cmd);
  resume_child(flags, pi);
  return TRUE;
}

static void patch_module(HMODULE mod);
static FARPROC WINAPI My_GetProcAddress(HMODULE mod, LPCSTR name);

static NTSTATUS NTAPI My_LdrLoadDll(PWSTR path, PULONG flags, PUNICODE_STRING name, PVOID *base) {
  NTSTATUS s = Real_LdrLoadDll(path, flags, name, base);
  if (NT_SUCCESS(s) && base && *base) patch_module((HMODULE)*base);
  return s;
}

static struct {
  void **real;
  void *mine;
  void *kernel32_stub;
} g_hooks[] = {
    {(void **)&Real_NtCreateFile, (void *)My_NtCreateFile, NULL},
    {(void **)&Real_NtOpenFile, (void *)My_NtOpenFile, NULL},
    {(void **)&Real_LdrLoadDll, (void *)My_LdrLoadDll, NULL},
    {(void **)&Real_CreateProcessW, (void *)My_CreateProcessW, NULL},
    {(void **)&Real_NtQueryDirectoryFile, (void *)My_NtQueryDirectoryFile, NULL},
    {(void **)&Real_NtQueryDirectoryFileEx, (void *)My_NtQueryDirectoryFileEx, NULL},
    {(void **)&Real_GetProcAddress, (void *)My_GetProcAddress, NULL},
    {(void **)&Real_CreateProcessA, (void *)My_CreateProcessA, NULL},
    {(void **)&Real_CreateProcessAsUserW, (void *)My_CreateProcessAsUserW, NULL},
    {(void **)&Real_CreateProcessAsUserA, (void *)My_CreateProcessAsUserA, NULL},
    {(void **)&Real_NtQueryAttributesFile, (void *)My_NtQueryAttributesFile, NULL},
    {(void **)&Real_NtQueryFullAttributesFile, (void *)My_NtQueryFullAttributesFile, NULL},
    {(void **)&Real_NtQueryInformationByName, (void *)My_NtQueryInformationByName, NULL},
    {(void **)&Real_NtSetInformationFile, (void *)My_NtSetInformationFile, NULL},
};
#define NHOOKS (sizeof g_hooks / sizeof g_hooks[0])
#define HOOK_CREATE_PROCESS 3
#define HOOK_GET_PROC_ADDRESS 6
#define HOOK_CREATE_PROCESS_A 7
#define HOOK_CREATE_PROCESS_AS_USER_W 8
#define HOOK_CREATE_PROCESS_AS_USER_A 9

// Runtimes such as libuv look ntdll functions up by name instead of importing them, so
// lookups of a hooked function return the hook.
static FARPROC WINAPI My_GetProcAddress(HMODULE mod, LPCSTR name) {
  FARPROC p = Real_GetProcAddress(mod, name);
  for (size_t i = 0; p && i < NHOOKS; i++)
    if (*g_hooks[i].real && ((void *)p == *g_hooks[i].real || (void *)p == g_hooks[i].kernel32_stub))
      return (FARPROC)g_hooks[i].mine;
  return p;
}

static void patch_module(HMODULE mod) {
  if (mod == g_self) return;
  BYTE *b = (BYTE *)mod;
  IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(b + ((IMAGE_DOS_HEADER *)b)->e_lfanew);
  IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  if (!dir.VirtualAddress) return;
  for (IMAGE_IMPORT_DESCRIPTOR *d = (IMAGE_IMPORT_DESCRIPTOR *)(b + dir.VirtualAddress); d->Name; d++) {
    for (IMAGE_THUNK_DATA *t = (IMAGE_THUNK_DATA *)(b + d->FirstThunk); t->u1.Function; t++) {
      void **slot = (void **)&t->u1.Function;
      for (size_t i = 0; i < NHOOKS; i++) {
        // A hook whose original this Windows build does not export would call NULL.
        if (!*g_hooks[i].real) continue;
        if (*slot != *g_hooks[i].real && (!g_hooks[i].kernel32_stub || *slot != g_hooks[i].kernel32_stub)) continue;
        DWORD old;
        VirtualProtect(slot, sizeof *slot, PAGE_READWRITE, &old);
        *slot = g_hooks[i].mine;
        VirtualProtect(slot, sizeof *slot, old, &old);
      }
    }
  }
}

BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID reserved) {
  (void)reserved;
  if (reason != DLL_PROCESS_ATTACH) return TRUE;
  g_self = hinst;
  GetModuleFileNameW(hinst, g_dll, MAX_PATH);

  g_out_len = GetEnvironmentVariableW(L"FSTRACE_OUT", g_out, MAX_PATH);
  if (g_out_len && g_out_len < MAX_PATH)
    g_log = CreateFileW(g_out, GENERIC_READ | FILE_APPEND_DATA,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, 0, NULL);
  char label[CALLS_LABEL_LEN];
  g_counted = g_log != INVALID_HANDLE_VALUE && read_log(0, label, sizeof label) &&
              memcmp(label, CALLS_LABEL, sizeof label) == 0;

  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  HMODULE kb = GetModuleHandleW(L"kernelbase.dll");
  Real_NtCreateFile = (PFN_NtCreateFile)GetProcAddress(ntdll, "NtCreateFile");
  Real_NtOpenFile = (PFN_NtOpenFile)GetProcAddress(ntdll, "NtOpenFile");
  Real_LdrLoadDll = (PFN_LdrLoadDll)GetProcAddress(ntdll, "LdrLoadDll");
  Real_NtSetInformationFile = (PFN_NtSetInformationFile)GetProcAddress(ntdll, "NtSetInformationFile");
  Real_CreateProcessW = (PFN_CreateProcessW)GetProcAddress(kb, "CreateProcessW");
  Real_NtQueryDirectoryFile = (PFN_NtQueryDirectoryFile)GetProcAddress(ntdll, "NtQueryDirectoryFile");
  Real_NtQueryDirectoryFileEx = (PFN_NtQueryDirectoryFileEx)GetProcAddress(ntdll, "NtQueryDirectoryFileEx");
  Real_GetProcAddress = (PFN_GetProcAddress)GetProcAddress(kb, "GetProcAddress");
  Real_NtQueryAttributesFile = (PFN_NtQueryAttributesFile)GetProcAddress(ntdll, "NtQueryAttributesFile");
  Real_NtQueryFullAttributesFile = (PFN_NtQueryAttributesFile)GetProcAddress(ntdll, "NtQueryFullAttributesFile");
  // Windows 10 1709 and later.
  Real_NtQueryInformationByName = (PFN_NtQueryInformationByName)GetProcAddress(ntdll, "NtQueryInformationByName");
  Real_CreateProcessA = (PFN_CreateProcessA)GetProcAddress(kb, "CreateProcessA");
  Real_CreateProcessAsUserW = (PFN_CreateProcessAsUserW)GetProcAddress(kb, "CreateProcessAsUserW");
  Real_CreateProcessAsUserA = (PFN_CreateProcessAsUserA)GetProcAddress(kb, "CreateProcessAsUserA");
  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  g_hooks[HOOK_CREATE_PROCESS].kernel32_stub = (void *)GetProcAddress(k32, "CreateProcessW");
  g_hooks[HOOK_GET_PROC_ADDRESS].kernel32_stub = (void *)GetProcAddress(k32, "GetProcAddress");
  g_hooks[HOOK_CREATE_PROCESS_A].kernel32_stub = (void *)GetProcAddress(k32, "CreateProcessA");
  g_hooks[HOOK_CREATE_PROCESS_AS_USER_W].kernel32_stub = (void *)GetProcAddress(k32, "CreateProcessAsUserW");
  g_hooks[HOOK_CREATE_PROCESS_AS_USER_A].kernel32_stub = (void *)GetProcAddress(k32, "CreateProcessAsUserA");

  HMODULE mods[1024];
  DWORD needed;
  if (K32EnumProcessModules(GetCurrentProcess(), mods, sizeof mods, &needed))
    for (DWORD i = 0; i < needed / sizeof(HMODULE) && i < 1024; i++) patch_module(mods[i]);
  return TRUE;
}
