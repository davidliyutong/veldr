# veldr-holder

The same executable owns one root and its process group in either PTY or Pipe mode. Choose the mode at launch. No further daemon or public listener is involved.

## PTY

One process per built-in terminal ([21](../../docs/features/21-terminal-core.md)) owns the PTY, process group and native Ghostty state. It runs detached so a replacement core can recover both output and input modes over the private unix socket (`<run>/pty/<addr>.sock`). `machine.exec` uses a byte stream without an emulator. The wire contract is `protocol.h`.

### Invariants

- The wire protocol is a contract across releases, since a newer node adopts the holders an older one started: extend it through HELLO's `v`, and keep `STOP` the same frame in every version, so a node can end a holder whose version it does not speak.
- Never wait for a viewer while draining the PTY. Retain a bounded byte suffix. If the suffix is incomplete or crosses a resize, resume a managed terminal from a checkpoint taken at an exact position. Finish sending that checkpoint before replaying later bytes. Drop a client that stops reading.
- A newly accepted client replaces the attached one, so a new node takes over without ending the terminal.
- It never takes over a live socket: at start it removes only a stale one, and at exit only the socket it bound.
- It never runs without an owner: a holder whose launcher left before it reported ready ends its program and exits, and one whose socket path no longer names its socket stops as on `STOP`, since no node can reach it again.
- Only the same user reaches it: its directory is 0700, its socket 0600, every connection's peer user id is checked, and `SIGNAL` forwards only an allowlist of job-control and termination signals.
- On macOS a detached holder starts itself again disclaimed (`responsibility_spawnattrs_setdisclaim`), so macOS holds the holder, not the node, responsible for the terminal's programs, and their Full Disk Access is what the holder's file was granted; the node installs it at a fixed path per host for that reason.
- After its program exits, a holder keeps its socket open for a grace period (`--exit-grace-ms`), so a node that reconnects late still reads the exit status and the last output.
- An exit no stop asked for is also left in `<addr>.exit` beside the socket (`"<exit_code> <signal> <pid>\n"`, 0600, renamed into place; `protocol.h`) before any node is told, so a node that comes back after the holder is gone knows how the program ended; the pid ties the record to that program, and none is written once the socket is no longer the holder's. At startup the holder pre-reserves a 64-byte `<addr>.exitres` file (`O_CREAT|O_EXCL|O_NOFOLLOW`, 0600) so committing `.exit` via `pwrite`, `ftruncate`, `fsync` and `rename` needs no new data block under `ENOSPC`; the node removes `.exit` once it knows and cleans orphan `*.exitres` files with no live holder at startup. A holder of an earlier release leaves none.
- Startup failures in `--detach` mode are written as structured JSON (`ok: false`, `stage`, `errno`, `error`) to `stdout` so the node classifies `openpty`, `sock_bind`, `chdir` and `execvp` failures without parsing prose.

## Pipe

The [chat host](../../docs/features/37-agent-chats.md) registers the agent’s process identity before allowing execution. A private pair of control pipes carries readiness, stop and exit. Close it on exec. The agent’s standard streams remain independent. A pipe has no terminal socket, VT state or replay.

A normal stop allows protocol completion, then closes input and escalates from TERM to KILL only for the confirmed group. Bound the drain after the final status. Loss of the owner ends the run. Loss of the holder requires checking the ledger and process start identities before a replacement can run. A recorded PID alone never authorizes a signal.

Built and tested by [`native/build.sh`](../README.md).
