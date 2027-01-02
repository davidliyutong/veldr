/* Minimal Win32 CreateProcessW wrapper for Windows-host native builds.
 *
 * Native Windows cargo.exe/rustc.exe/cc-rs cannot execute #!/usr/bin/env bash
 * scripts directly, and cmd.exe (.cmd) wrappers suffer from an 8,191-char
 * command-line limit and quote/metacharacter mangling (e.g. --cfg feature="x").
 *
 * Compiled once per build cache into `<linker_dir>/win-exec.exe` and copied to
 * each wrapper name (`zig-ar.exe`, `zig-cc-<plat>.exe`, `rustc-repro.exe`, ...).
 * Each `<name>.exe` reads UTF-8 directives from `<name>.cfg` beside itself:
 *   env:KEY=VALUE   set environment variable before spawning
 *   arg:VALUE       prepend argument (first arg: is the executable to spawn)
 * Then appends this process's argv[1..] verbatim using exact Win32
 * CommandLineToArgvW quoting rules and propagates the child's exit code.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

typedef struct {
  wchar_t *data;
  size_t len;
  size_t cap;
} WBuf;

static void wbuf_reserve(WBuf *b, size_t extra) {
  size_t need = b->len + extra + 1;
  if (need <= b->cap) return;
  size_t cap = b->cap ? b->cap : 256;
  while (cap < need) cap *= 2;
  wchar_t *next = (wchar_t *)realloc(b->data, cap * sizeof(wchar_t));
  if (!next) {
    fwprintf(stderr, L"win-exec: out of memory\n");
    exit(127);
  }
  b->data = next;
  b->cap = cap;
}

static void wbuf_push(WBuf *b, wchar_t c) {
  wbuf_reserve(b, 1);
  b->data[b->len++] = c;
  b->data[b->len] = L'\0';
}

static void wbuf_append(WBuf *b, const wchar_t *s) {
  size_t n = wcslen(s);
  wbuf_reserve(b, n);
  memcpy(b->data + b->len, s, n * sizeof(wchar_t));
  b->len += n;
  b->data[b->len] = L'\0';
}

static void append_quoted_arg(WBuf *b, const wchar_t *arg) {
  /* Quote empty args, leading '@' (so MSYS2/Cygwin bash.exe does not expand
   * @response-files on whitespace before the script sees them), and args with
   * whitespace, quotes, or glob metacharacters. */
  int need_quotes = (arg[0] == L'\0' || arg[0] == L'@');
  for (const wchar_t *p = arg; *p && !need_quotes; ++p) {
    if (*p == L' ' || *p == L'\t' || *p == L'\n' || *p == L'\v' || *p == L'"' || *p == L'*' || *p == L'?') {
      need_quotes = 1;
    }
  }
  if (!need_quotes) {
    wbuf_append(b, arg);
    return;
  }
  wbuf_push(b, L'"');
  for (const wchar_t *p = arg; ;) {
    size_t n_bs = 0;
    while (*p == L'\\') {
      ++n_bs;
      ++p;
    }
    if (*p == L'\0') {
      for (size_t i = 0; i < n_bs * 2; ++i) wbuf_push(b, L'\\');
      break;
    } else if (*p == L'"') {
      for (size_t i = 0; i < n_bs * 2 + 1; ++i) wbuf_push(b, L'\\');
      wbuf_push(b, L'"');
      ++p;
    } else {
      for (size_t i = 0; i < n_bs; ++i) wbuf_push(b, L'\\');
      wbuf_push(b, *p);
      ++p;
    }
  }
  wbuf_push(b, L'"');
}

static wchar_t *utf8_to_wide(const char *s, size_t len) {
  if (len == 0) {
    wchar_t *empty = (wchar_t *)calloc(1, sizeof(wchar_t));
    if (!empty) exit(127);
    return empty;
  }
  int need = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
  if (need <= 0) {
    fwprintf(stderr, L"win-exec: invalid UTF-8 in config\n");
    exit(127);
  }
  wchar_t *out = (wchar_t *)malloc(((size_t)need + 1) * sizeof(wchar_t));
  if (!out) exit(127);
  MultiByteToWideChar(CP_UTF8, 0, s, (int)len, out, need);
  out[need] = L'\0';
  return out;
}

static wchar_t *self_cfg_path(void) {
  DWORD cap = 512;
  wchar_t *buf = NULL;
  for (;;) {
    buf = (wchar_t *)malloc((size_t)cap * sizeof(wchar_t));
    if (!buf) exit(127);
    DWORD n = GetModuleFileNameW(NULL, buf, cap);
    if (n == 0) {
      fwprintf(stderr, L"win-exec: GetModuleFileNameW failed (%lu)\n", GetLastError());
      exit(127);
    }
    if (n < cap - 1) {
      const wchar_t *slash = wcsrchr(buf, L'\\');
      const wchar_t *fslash = wcsrchr(buf, L'/');
      if (fslash && (!slash || fslash > slash)) slash = fslash;
      wchar_t *dot = wcsrchr(buf, L'.');
      if (dot && (!slash || dot > slash)) {
        *dot = L'\0';
      }
      size_t base_len = wcslen(buf);
      wchar_t *cfg = (wchar_t *)malloc((base_len + 5) * sizeof(wchar_t));
      if (!cfg) exit(127);
      memcpy(cfg, buf, base_len * sizeof(wchar_t));
      memcpy(cfg + base_len, L".cfg", 5 * sizeof(wchar_t));
      free(buf);
      return cfg;
    }
    free(buf);
    cap *= 2;
    if (cap > 65536) exit(127);
  }
}

static char *read_file_all(const wchar_t *path, size_t *out_len) {
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    fwprintf(stderr, L"win-exec: cannot open config %ls (%lu)\n", path, GetLastError());
    exit(127);
  }
  LARGE_INTEGER sz;
  if (!GetFileSizeEx(h, &sz) || sz.QuadPart < 0 || sz.QuadPart > (1 << 20)) {
    CloseHandle(h);
    fwprintf(stderr, L"win-exec: invalid config size for %ls\n", path);
    exit(127);
  }
  size_t total = (size_t)sz.QuadPart;
  char *buf = (char *)malloc(total + 1);
  if (!buf) exit(127);
  size_t off = 0;
  while (off < total) {
    DWORD got = 0;
    if (!ReadFile(h, buf + off, (DWORD)(total - off), &got, NULL) || got == 0) {
      CloseHandle(h);
      fwprintf(stderr, L"win-exec: read error on %ls (%lu)\n", path, GetLastError());
      exit(127);
    }
    off += got;
  }
  CloseHandle(h);
  buf[total] = '\0';
  *out_len = total;
  return buf;
}

int wmain(int argc, wchar_t **argv) {
  wchar_t *cfg_path = self_cfg_path();
  size_t cfg_len = 0;
  char *cfg = read_file_all(cfg_path, &cfg_len);
  free(cfg_path);

  wchar_t **prefix = NULL;
  size_t prefix_len = 0;
  size_t prefix_cap = 0;

  char *line = cfg;
  while (line && *line) {
    char *nl = strchr(line, '\n');
    size_t len = nl ? (size_t)(nl - line) : strlen(line);
    if (len > 0 && line[len - 1] == '\r') --len;

    if (len >= 4 && memcmp(line, "env:", 4) == 0) {
      const char *rest = line + 4;
      size_t rlen = len - 4;
      const char *eq = (const char *)memchr(rest, '=', rlen);
      if (eq) {
        wchar_t *k = utf8_to_wide(rest, (size_t)(eq - rest));
        wchar_t *v = utf8_to_wide(eq + 1, rlen - (size_t)(eq - rest) - 1);
        SetEnvironmentVariableW(k, v);
        free(k);
        free(v);
      }
    } else if (len >= 4 && memcmp(line, "arg:", 4) == 0) {
      if (prefix_len == prefix_cap) {
        prefix_cap = prefix_cap ? prefix_cap * 2 : 8;
        prefix = (wchar_t **)realloc(prefix, prefix_cap * sizeof(wchar_t *));
        if (!prefix) exit(127);
      }
      prefix[prefix_len++] = utf8_to_wide(line + 4, len - 4);
    }

    line = nl ? nl + 1 : NULL;
  }
  free(cfg);

  if (prefix_len == 0) {
    fwprintf(stderr, L"win-exec: config has no arg: entries\n");
    return 127;
  }

  /* Normalize forward slashes in application path for CreateProcessW. */
  size_t prog_len = wcslen(prefix[0]);
  wchar_t *prog = (wchar_t *)malloc((prog_len + 1) * sizeof(wchar_t));
  if (!prog) exit(127);
  for (size_t i = 0; i <= prog_len; ++i) {
    prog[i] = (prefix[0][i] == L'/') ? L'\\' : prefix[0][i];
  }

  WBuf cmd = {0};
  for (size_t i = 0; i < prefix_len; ++i) {
    if (i > 0) wbuf_push(&cmd, L' ');
    append_quoted_arg(&cmd, prefix[i]);
  }
  for (int i = 1; i < argc; ++i) {
    wbuf_push(&cmd, L' ');
    append_quoted_arg(&cmd, argv[i]);
  }

  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof(si));
  si.cb = sizeof(si);
  ZeroMemory(&pi, sizeof(pi));

  BOOL ok = CreateProcessW(prog, cmd.data, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi);
  if (!ok) {
    fwprintf(stderr, L"win-exec: CreateProcessW(%ls) failed (%lu)\n", prog, GetLastError());
    free(prog);
    free(cmd.data);
    return 127;
  }

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exit_code = 1;
  GetExitCodeProcess(pi.hProcess, &exit_code);
  CloseHandle(pi.hProcess);
  CloseHandle(pi.hThread);
  free(prog);
  free(cmd.data);
  for (size_t i = 0; i < prefix_len; ++i) free(prefix[i]);
  free(prefix);
  return (int)exit_code;
}
