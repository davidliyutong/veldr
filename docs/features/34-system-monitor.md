# 34 · System Monitor and Task Manager

The `monitor` plugin shows which machine is busy, short of memory or holding a GPU (a live card per machine and a status bar item) and a Task Manager with each machine's process tree and guarded signals, without root or extra binaries on the machines.

## Decisions

### Polled only while shown

The card, the overlay and the Task Manager poll while open; the status bar item samples a lighter summary less often and pauses while the window is unfocused; nothing runs on a machine while nothing shows it. Rejected: always-on streaming from every machine, which spends ssh bandwidth and CPU on idle machines.

### Two hover cards of one dashboard

The status bar's item and a sidebar machine row show the same dashboard in the kit's hover card ([52](52-ui-components.md#overlays)): the status item's pins on a click (it has no other action), the row's opens only while ⌘ (Ctrl on Windows and Linux) is held, since a row's plain hover and its ⌘-click (selecting) are the sidebar's. Both pin with a press in them, and Pin as Panel opens the Task Manager pinned to the machine. One card serves every row (the kit's `triggers`), so the pointer crossing other rows on its way to the card keeps it (the kit's corridor) instead of each row's card taking over. Rejected: the overlay's own hover, corridor and Escape code, which differed from every other card's (it closed on any Escape, also a terminal's), and a card per row drawn by the sidebar, which would import the plugin.

### One sample shared, with a minimum rate window

A node shares one sample among its hubs and a hub one among its pages, so rates and CPU shares cover one interval whoever asks (`machine.ts`). Because the status bar's summary poll and the Task Manager's full poll use distinct cache keys and may arrive milliseconds apart, the node's rate accumulator holds a minimum sampling window (`500 ms`) before advancing its anchor: back-to-back callers reuse the last valid rate instead of overwriting the anchor and collapsing throughput or CPU percentages to zero, while summary polls skip network/disk counter reads and omit throughput points from the UI's sparkline history. A hung sensor read leaves a sample without sensors rather than delaying it.

### What the system already has

Linux is read from `/proc`, `/sys` and `statfs`, NVIDIA GPUs through `nvidia-smi`; macOS from `node:os` and its own tools without a shell (no `top` process). Rejected: a third-party metrics library, more dependencies for numbers these already give. Without root a Mac reports only its battery's temperature.

### Each Task Manager watches its own machine

Which machine a Task Manager shows is its scope ([52](52-ui-components.md#panels)), kept per instance: the sidebar's (or the dock's) follows the machine shown, a pane's follows its pane's machine, and either may be locked to another with a one-click lock/follow toggle beside the selector; the status bar's monitor item has the same machine lock so a user can watch a remote host while working elsewhere. Rejected: one machine for every Task Manager, which made two of them side by side show the same processes and made a pin in one move the other. Opening it for a machine (the machine card) pins the instance it shows in; opening it in a pane lets the pane follow its own machine, and takes it out of the sidebar or the dock, wherever it was.

### The machine's load beside its scope

CPU, memory, the busiest GPU, disk I/O and network throughput sit in the header's third row, beside the machine they are of; their hover card and the panel's compact I/O & network cards add cores, load, swap, each GPU, adaptive throughput sparklines, cumulative bytes, active network interfaces, the processes and the uptime. Rejected: the first row, which holds actions that fold into "⋯" by priority (a reading folded there is no menu item) and which a pane shares with its own actions; a band of its own, which wrapped in a narrow sidebar.

### Removable storage is on demand and machine-managed

Listing and mounting, unmounting or safely ejecting external USB, SD/MMC or Thunderbolt volumes runs strictly on demand when the Task Manager's removable-storage drawer opens, never inside the 2 s metrics poll (spawning `diskutil` or `lsblk` every 2 s adds measurable overhead). On Linux, `lsblk`'s supported columns are probed once and cached to accommodate older `util-linux` releases (`MOUNTPOINTS` requires 2.37, `PATH`/`FSUSED`/`FSAVAIL` require 2.33, `--json` requires 2.27), falling back directly to `/sys/block/*` plus `/proc/self/mountinfo` when `--json` is absent; mutations invoke fixed-path `udisksctl` with `--no-user-interaction` and closed stdin because SSH nodes run in an inactive `systemd-logind` seat where an interactive prompt would hang `pkttyagent`, surfacing polkit refusals explicitly as `polkit_denied`. On macOS, fixed-path `/usr/sbin/diskutil` inspects external physical disks (and APFS containers backed by them) while excluding internal and synthetic OS containers. Rejected: exposing volume mutations under the `monitor` operation category — a grant intended for reading metrics or signalling user processes must not allow unmounting or ejecting a shared host's disks, so `/api/m/:id/p/monitor/volumes/*` maps to the `machines` operation category without the `plugin:monitor` tag.

### Ending the product's own processes always asks

The product's own processes (its node, terminal core, `pty-holder`s, chat host) hold terminals and agents, so ending one asks whatever `monitor.confirmKill` says, and the question names them. With the question off, a kill is a held press ([52](52-ui-components.md#guards)) instead.

### A process's pane, from its terminal

A process with a terminal tells its tty, and the user's own also its working directory; the Task Manager finds the pane it runs in from the terminal records' pids, since a terminal's program leads its session and owns its tty (`pty-holder` makes it so), else through its parents. No terminal core is asked: herdr-core and the node's own core report the same pid, and nodes of earlier releases, which tell no tty, are matched by parents alone. Directories are read only for processes with a terminal, which keeps a poll from reading every process's.

### Non-goals

Stored history and alerting.

## Invariants

- The machine sends only `TERM`, `KILL`, `INT`, `HUP`, `STOP` or `CONT`, never to a pid at or below 1 or to the agent itself, and runs no shell (`machine/signal.ts`).
- The signal route is mutating: refused below `operate` and audited with pid and signal.
- Removable-volume routes live under `/api/m/:id/p/monitor/volumes/...` in the `machines` operation category (never `monitor`, never reachable by mobile clients or plugin-only `monitor` grants), require `operate` and audit the device id and action.
- Before running `mount`, `unmount` or `eject`, the node re-scans removable external volumes live, invokes fixed-path `udisksctl` (`--no-user-interaction`, `stdin: 'ignore'`) or `/usr/sbin/diskutil` with no shell, and refuses any device not on the freshly verified removable list or carrying (or sharing a whole disk with) a protected system or node-data mount point (`machine/volumes.ts`).
- The ⌘-hover card finds the sidebar's machine rows by `[data-machine-head]` in `[data-machine]`, so the sidebar imports nothing from the plugin.
