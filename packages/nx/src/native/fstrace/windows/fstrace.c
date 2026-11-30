// Loaded into every process in the traced tree. Rebinds import-table entries for ntdll's
// file opens and directory queries and for CreateProcessW, records successful read-opens
// of regular files and directory listings to %FSTRACE_OUT%, and injects itself into child
// processes.
#include "fstrace.h"
#include <winternl.h>
#include <psapi.h>

#ifndef FILE_DIRECTORY_FILE
#define FILE_DIRECTORY_FILE 0x00000001
#endif
#define READS (FILE_READ_DATA | FILE_EXECUTE | GENERIC_READ | GENERIC_EXECUTE | GENERIC_ALL | MAXIMUM_ALLOWED)

typedef NTSTATUS(NTAPI *PFN_NtCreateFile)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
                                          PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
typedef NTSTATUS(NTAPI *PFN_NtOpenFile)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, ULONG, ULONG);
typedef NTSTATUS(NTAPI *PFN_LdrLoadDll)(PWSTR, PULONG, PUNICODE_STRING, PVOID *);
typedef NTSTATUS(NTAPI *PFN_NtQueryDirectoryFile)(HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG,
                                                  FILE_INFORMATION_CLASS, BOOLEAN, PUNICODE_STRING, BOOLEAN);
typedef NTSTATUS(NTAPI *PFN_NtQueryDirectoryFileEx)(HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG,
                                                    FILE_INFORMATION_CLASS, ULONG, PUNICODE_STRING);
typedef FARPROC(WINAPI *PFN_GetProcAddress)(HMODULE, LPCSTR);

static PFN_NtCreateFile Real_NtCreateFile;
static PFN_NtOpenFile Real_NtOpenFile;
static PFN_LdrLoadDll Real_LdrLoadDll;
static PFN_CreateProcessW Real_CreateProcessW;
static PFN_NtQueryDirectoryFile Real_NtQueryDirectoryFile;
static PFN_NtQueryDirectoryFileEx Real_NtQueryDirectoryFileEx;
static PFN_GetProcAddress Real_GetProcAddress;
static HANDLE g_log = INVALID_HANDLE_VALUE;
static WCHAR g_out[MAX_PATH];
static DWORD g_out_len;
static HMODULE g_self;
static WCHAR g_dll[MAX_PATH];
static __declspec(thread) int t_busy;

// Writes `<prefix><path>` for an open handle. Absolute DOS paths in `oa` are used as given;
// anything else asks the kernel.
static void write_path(const char *prefix, HANDLE h, POBJECT_ATTRIBUTES oa) {
  WCHAR wbuf[1024];
  const WCHAR *p;
  DWORD n;
  UNICODE_STRING *name = oa ? oa->ObjectName : NULL;
  if (name && !oa->RootDirectory && name->Length >= 14 && wcsncmp(name->Buffer, L"\\??\\", 4) == 0 &&
      name->Buffer[5] == L':') {
    p = name->Buffer + 4;
    n = name->Length / sizeof(WCHAR) - 4;
  } else {
    n = GetFinalPathNameByHandleW(h, wbuf, 1024, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (n == 0 || n >= 1024) return;
    p = wbuf;
    if (n > 4 && wcsncmp(p, L"\\\\?\\", 4) == 0) {
      p += 4;
      n -= 4;
    }
  }
  char out[4110];
  size_t plen = strlen(prefix);
  memcpy(out, prefix, plen);
  int len = WideCharToMultiByte(CP_UTF8, 0, p, n, out + plen, (int)(sizeof out - plen - 1), NULL, NULL);
  if (len <= 0) return;
  len += (int)plen;
  out[len++] = '\n';
  DWORD written;
  WriteFile(g_log, out, len, &written, NULL);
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
  out[len++] = '\n';
  DWORD written;
  WriteFile(g_log, out, len, &written, NULL);
}

// Marks a child whose subtree is not traced, so a consumer can distrust the read list.
static void record_untraced(LPCWSTR app, LPWSTR cmd) { record_command("!untraced ", app, cmd); }

static void maybe_record(NTSTATUS s, HANDLE *h, ACCESS_MASK access, POBJECT_ATTRIBUTES oa, ULONG opts) {
  if (!NT_SUCCESS(s) || !(access & READS) || (opts & FILE_DIRECTORY_FILE) || g_log == INVALID_HANDLE_VALUE || t_busy)
    return;
  t_busy = 1;
  DWORD err = GetLastError();
  record(*h, oa);
  SetLastError(err);
  t_busy = 0;
}

static void maybe_record_listing(NTSTATUS s, HANDLE dir) {
  if (!NT_SUCCESS(s) || g_log == INVALID_HANDLE_VALUE || t_busy) return;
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

static BOOL WINAPI My_CreateProcessW(LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                     BOOL inherit, DWORD flags, LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si,
                                     LPPROCESS_INFORMATION pi) {
  // Its environment reads go through no hook, so the call reads all of it.
  record_command("!exec ", app, cmd);
  WCHAR *carried;
  BOOL logged = carry_env(env, flags, &carried);
  DWORD create_flags = flags | CREATE_SUSPENDED | (carried ? CREATE_UNICODE_ENVIRONMENT : 0);
  BOOL ok = Real_CreateProcessW(app, cmd, pa, ta, inherit, create_flags, carried ? carried : env, cwd, si, pi);
  DWORD err = GetLastError();
  if (carried) HeapFree(GetProcessHeap(), 0, carried);
  if (!ok) {
    SetLastError(err);
    return FALSE;
  }
  if (!logged || !fstrace_inject(pi->hProcess, pi->hThread, g_dll, Real_CreateProcessW)) record_untraced(app, cmd);
  if (!(flags & CREATE_SUSPENDED)) ResumeThread(pi->hThread);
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
};
#define NHOOKS (sizeof g_hooks / sizeof g_hooks[0])
#define HOOK_CREATE_PROCESS 3
#define HOOK_GET_PROC_ADDRESS 6

// Runtimes such as libuv look ntdll functions up by name instead of importing them, so
// lookups of a hooked function return the hook.
static FARPROC WINAPI My_GetProcAddress(HMODULE mod, LPCSTR name) {
  FARPROC p = Real_GetProcAddress(mod, name);
  for (size_t i = 0; p && i < NHOOKS; i++)
    if ((void *)p == *g_hooks[i].real || (void *)p == g_hooks[i].kernel32_stub) return (FARPROC)g_hooks[i].mine;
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
    g_log = CreateFileW(g_out, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                        OPEN_EXISTING, 0, NULL);

  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  HMODULE kb = GetModuleHandleW(L"kernelbase.dll");
  Real_NtCreateFile = (PFN_NtCreateFile)GetProcAddress(ntdll, "NtCreateFile");
  Real_NtOpenFile = (PFN_NtOpenFile)GetProcAddress(ntdll, "NtOpenFile");
  Real_LdrLoadDll = (PFN_LdrLoadDll)GetProcAddress(ntdll, "LdrLoadDll");
  Real_CreateProcessW = (PFN_CreateProcessW)GetProcAddress(kb, "CreateProcessW");
  Real_NtQueryDirectoryFile = (PFN_NtQueryDirectoryFile)GetProcAddress(ntdll, "NtQueryDirectoryFile");
  Real_NtQueryDirectoryFileEx = (PFN_NtQueryDirectoryFileEx)GetProcAddress(ntdll, "NtQueryDirectoryFileEx");
  Real_GetProcAddress = (PFN_GetProcAddress)GetProcAddress(kb, "GetProcAddress");
  HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
  g_hooks[HOOK_CREATE_PROCESS].kernel32_stub = (void *)GetProcAddress(k32, "CreateProcessW");
  g_hooks[HOOK_GET_PROC_ADDRESS].kernel32_stub = (void *)GetProcAddress(k32, "GetProcAddress");

  HMODULE mods[1024];
  DWORD needed;
  if (K32EnumProcessModules(GetCurrentProcess(), mods, sizeof mods, &needed))
    for (DWORD i = 0; i < needed / sizeof(HMODULE) && i < 1024; i++) patch_module(mods[i]);
  return TRUE;
}
