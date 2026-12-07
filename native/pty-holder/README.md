# pty-holder

Minimal, zero-dependency POSIX C11 per-PTY persistence daemon.

Each `pty-holder` process owns exactly one PTY master file descriptor, one child process group, one bounded circular output ring buffer (default 2 MiB), and one private unix domain socket (`0600`). Because it runs detached from the node that started it, restarting, upgrading, or recovering the machine node leaves live user terminals untouched, and the replacement node reattaches to `<run>/pty/<addr>.sock` with ring-buffer replay. The node installs it at a fixed path per host (`<hostDir>/pty-holder`, by its SHA-256, from the copy its build carries); on macOS a detached holder starts itself again with `posix_spawn` and `responsibility_spawnattrs_setdisclaim`, so macOS holds the holder, not the node, responsible for the terminal's programs, and the Full Disk Access granted to that path is what they get. It is the per-terminal half of the node's own terminal core ([21](../../docs/features/21-terminal-core.md)).

## CLI

```sh
pty-holder --sock <path> [--cols <N>] [--rows <N>] [--cwd <dir>] \
           [--ring-bytes <N>] [--exit-grace-ms <N>] [--detach] -- <argv...>
```

| Flag | Default | Description |
| --- | --- | --- |
| `--sock <path>` | required | Unix domain socket path (must fit in `sockaddr_un.sun_path`, 103 bytes on macOS, 107 on Linux). Parent directories are created with mode `0700`; socket is bound under `umask(0077)` and `chmod 0600`. |
| `--cols <N>` | `80` | Initial PTY column width (`1..65535`). |
| `--rows <N>` | `24` | Initial PTY row height (`1..65535`). |
| `--cwd <dir>` | inherited | Working directory for the child process (`chdir` before `execvp`). |
| `--ring-bytes <N>` | `2097152` | Ring buffer capacity in bytes, clamped to `65536..4194304` (64 KiB .. 4 MiB). |
| `--exit-grace-ms <N>` | `5000` | How long the socket stays open after child exit so a late-reconnecting node can observe the exit status and replay final output (`0..300000`). |
| `--detach` | off | Starts a detached session leader (`setsid()`; on macOS a disclaimed `posix_spawn` of itself with the internal `--ready-fd`, else `fork()`), waits until the child has exec'd and the socket is bound, prints a single readiness JSON line to stdout (`{"ok":true,"holder_pid":...,"pid":...,"pgid":...,"cols":...,"rows":...,"sock":"..."}`), and exits the launcher parent with code `0`. |
| `-- <argv...>` | required | Command and arguments executed in the PTY child session (`setsid`, `TIOCSCTTY`, `execvp`). |

## Wire Protocol (`protocol.h`)

All frames over the unix domain socket use a 5-byte big-endian header:

```text
[u8 kind][u32be length][payload (0 .. 1048576 bytes)]
```

### Client → Holder

| Kind | Name | Payload | Behavior |
| --- | --- | --- | --- |
| `0x01` | `INPUT` | Raw stdin bytes | Written non-blockingly to the PTY master FD (buffered up to 2 MiB if kernel PTY input queue is full). |
| `0x02` | `RESIZE` | `[u16be cols][u16be rows]` | Updates stored dimensions and calls `ioctl(master_fd, TIOCSWINSZ, ...)`. |
| `0x03` | `SIGNAL` | `[u32be signo]` | Delivers allowlisted signals (`SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGTERM`, `SIGKILL`, `SIGTSTP`, `SIGCONT`, `SIGWINCH`, `SIGUSR1`, `SIGUSR2`) to the child process group (`-child_pgid`) and, for interactive job-control/termination signals, the active PTY foreground process group (`tcgetpgrp(master_fd)`). Non-allowlisted signals are ignored. |
| `0x04` | `REPLAY` | `[u64be from_seq]` | Streams buffered ring bytes starting at `max(from_seq, ring_start_seq)` as `DATA` frames followed by `REPLAY_END`. |
| `0x05` | `STATUS` | empty | Replies with a fresh `HELLO` metadata snapshot. |
| `0x06` | `STOP` | empty | Sends `SIGTERM` to `-child_pgid`, waits up to 500 ms, escalates to `SIGKILL` if still running, unlinks the socket, and exits `0`. |

### Holder → Client

| Kind | Name | Payload | Semantics |
| --- | --- | --- | --- |
| `0x81` | `HELLO` | UTF-8 JSON | `{ "v": 1, "pid", "pgid", "cols", "rows", "exited", "exit_code", "signal", "ring_start_seq", "ring_end_seq" }`. Sent automatically on connect and on `STATUS`. When `exited` is `false`, `exit_code` and `signal` are `0`; on normal exit, `exit_code` is `WEXITSTATUS` and `signal` is `0`; on signal termination, `exit_code` is `-1` and `signal` is `WTERMSIG`. |
| `0x82` | `DATA` | `[u64be seq][raw bytes]` | PTY output bytes. `seq` is the monotonic 64-bit byte cursor immediately after the payload bytes (the chunk spans `[seq - len, seq)`), so passing `seq` to `REPLAY` resumes strictly after this chunk. |
| `0x83` | `EXITED` | UTF-8 JSON | `{ "exit_code", "signal" }`. Sent after draining remaining PTY output when the child exits (and on connect if already exited). |
| `0x84` | `REPLAY_END` | `[u64be ring_end_seq]` | Marks completion of a `REPLAY` request and transition to live `DATA` delivery. |

## Security & Robustness

- **Socket permissions**: parent directories created with `0700`; socket bound under `umask(0077)` and explicitly `chmod 0600`.
- **Peer UID authentication**: every `accept()`ed connection is verified against `geteuid()` using `getpeereid()` on macOS/BSD and `SO_PEERCRED` on Linux; connections failing verification or from another UID are closed immediately.
- **No takeover of live sockets**: startup refuses to unlink a non-socket path or a socket with an active listener; only stale (`ECONNREFUSED`) sockets are removed before bind. On exit, the holder unlinks the socket only if its `(st_dev, st_ino)` still matches what it bound.
- **Seamless client takeover**: accepting a new authenticated client cleanly closes any previously attached client so a newly started node can take over without killing the PTY.
- **Backpressure isolation**: the PTY master is always drained into the bounded circular ring buffer on a non-blocking `poll()` loop. A client whose outbound queue is full (512 KiB) is fed from the ring from there on, as after a `REPLAY` (what the ring no longer holds is skipped, a `REPLAY_END` follows when it has caught up); one that makes no write progress for 5 s is disconnected. Neither blocks PTY reads, so child processes never deadlock on full PTY buffers.
- **Signal allowlist**: `SIGNAL` frames only forward allowlisted job-control and termination signals to `-child_pgid`.

## Lifecycle

1. **Startup**: validates socket path, spawns child in a new session (`setsid`, `TIOCSCTTY`, extra FDs closed), verifies `chdir`/`execvp` succeeded over an internal `FD_CLOEXEC` pipe, binds the unix socket, and signals readiness.
2. **Steady state**: single-threaded `poll()` loop sleeps with infinite timeout when idle and a client is attached (zero periodic wakeups), multiplexing PTY master I/O, client control frames, incoming connections, and the `SIGCHLD`/`SIGTERM`/`SIGINT` self-pipe.
3. **Exit & grace window**: on child exit, remaining kernel PTY output is drained into the ring buffer and emitted before `EXITED`. If a client was connected during child exit and closes after `EXITED` has been flushed (or any client sends `STOP`), the holder unlinks its socket and exits `0` immediately. Otherwise, the socket remains open for `--exit-grace-ms` so a reconnecting node can inspect `HELLO`/`EXITED` and replay tail output before cleanup.

4. **Never without an owner**: a holder whose launcher is gone before the readiness line could be written kills its child and exits. A holder with no client attached checks every 30 s, and as soon as its client disconnects, that its socket path still names the socket it bound; once it does not (unlinked, its directory removed), no node can attach again, so it stops as on `STOP`.

Built and tested by [`native/build.sh`](../README.md).
