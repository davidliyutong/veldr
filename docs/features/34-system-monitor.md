# 34 · System Monitor and Task Manager

The `monitor` plugin shows which machine is busy, short of memory or holding a GPU (a live card per machine and a status bar item) and a Task Manager with each machine's process tree and guarded signals, without root or extra binaries on the machines.

## Decisions

### Polled only while shown

The card, the overlay and the Task Manager poll while open; the status bar item samples a lighter summary less often and pauses while the window is unfocused; nothing runs on a machine while nothing shows it. Rejected: always-on streaming from every machine, which spends ssh bandwidth and CPU on idle machines.

### One sample shared

A node shares one sample among its hubs and a hub one among its pages, so rates and CPU shares cover one interval whoever asks (`machine.ts`). A hung sensor read leaves a sample without sensors rather than delaying it.

### What the system already has

Linux is read from `/proc`, `/sys` and `statfs`, NVIDIA GPUs through `nvidia-smi`; macOS from `node:os` and its own tools without a shell (no `top` process). Rejected: a third-party metrics library, more dependencies for numbers these already give. Without root a Mac reports only its battery's temperature.

### Ending the product's own processes always asks

The product's own processes (its node, terminal core, `pty-holder`s, chat host) hold terminals and agents, so ending one asks whatever `monitor.confirmKill` says, and the question names them. With the question off, a kill is a held press ([52](52-ui-components.md#guards)) instead.

### Non-goals

Stored history and alerting.

## Invariants

- The machine sends only `TERM`, `KILL`, `INT`, `HUP`, `STOP` or `CONT`, never to a pid at or below 1 or to the agent itself, and runs no shell (`machine/signal.ts`).
- The signal route is mutating: refused below `operate` and audited with pid and signal.
- The ⌘-hover overlay finds the sidebar's machine rows by `[data-machine-head]`, so the sidebar imports nothing from the plugin.
