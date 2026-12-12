# pty-holder

One small C11 process per terminal of the node's own terminal core ([21](../../docs/features/21-terminal-core.md)): it holds the terminal's PTY, its program's process group and a bounded ring of its output, and serves them on a private unix socket (`<run>/pty/<addr>.sock`). It runs detached from the node that started it, so the terminal survives the node's exit, upgrade or crash, and the next node attaches and replays the ring. Its wire protocol is `protocol.h`; its one caller is `backend/machine/termcore/holder.ts`.

## Invariants

- The wire protocol is a contract across releases, since a newer node adopts the holders an older one started: extend it through HELLO's `v`, and keep `STOP` the same frame in every version, so a node can end a holder whose version it does not speak.
- Reading the PTY never waits on a client: output always goes into the ring, a client that falls behind is fed from the ring (skipping what it no longer holds), and one that stops reading is dropped, so a program never blocks on a full PTY.
- A newly accepted client replaces the attached one, so a new node takes over without ending the terminal.
- It never takes over a live socket: at start it removes only a stale one, and at exit only the socket it bound.
- It never runs without an owner: a holder whose launcher left before it reported ready ends its program and exits, and one whose socket path no longer names its socket stops as on `STOP`, since no node can reach it again.
- Only the same user reaches it: its directory is 0700, its socket 0600, every connection's peer user id is checked, and `SIGNAL` forwards only an allowlist of job-control and termination signals.
- On macOS a detached holder starts itself again disclaimed (`responsibility_spawnattrs_setdisclaim`), so macOS holds the holder, not the node, responsible for the terminal's programs, and their Full Disk Access is what the holder's file was granted; the node installs it at a fixed path per host for that reason.
- After its program exits, a holder keeps its socket open for a grace period (`--exit-grace-ms`), so a node that reconnects late still reads the exit status and the last output.
- An exit no stop asked for is also left in `<addr>.exit` beside the socket (`"<exit_code> <signal> <pid>\n"`, 0600, renamed into place; `protocol.h`) before any node is told, so a node that comes back after the holder is gone knows how the program ended; the pid ties the record to that program, and none is written once the socket is no longer the holder's. At startup the holder pre-reserves a 64-byte `<addr>.exitres` file (`O_CREAT|O_EXCL|O_NOFOLLOW`, 0600) so committing `.exit` via `pwrite`, `ftruncate`, `fsync` and `rename` needs no new data block under `ENOSPC`; the node removes `.exit` once it knows and cleans orphan `*.exitres` files with no live holder at startup. A holder of an earlier release leaves none.
- Startup failures in `--detach` mode are written as structured JSON (`ok: false`, `stage`, `errno`, `error`) to `stdout` so the node classifies `openpty`, `sock_bind`, `chdir` and `execvp` failures without parsing prose.

Built and tested by [`native/build.sh`](../README.md).
