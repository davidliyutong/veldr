# 34 · System Monitor and Task Manager

## Context

Across several machines it is easy to lose sight of which host is busy, short of memory or holding a GPU. The `monitor` plugin shows a resource dashboard and a process tree, without root or extra binaries on the machines.

## Goals / non-goals

- **Dashboard**: a live card (CPU, memory, GPUs, network, disk, sensors), shown by holding ⌘ (Ctrl or Meta on Windows and Linux) over a machine in the sidebar, and from a status bar item (`monitor.statusBar`).
- **Task Manager** (`view.panel.monitor`, also a pane or tab): a process tree or list with search, sorting by subtree totals, details and guarded signals (`monitor.confirmKill`); tree or list, expand and collapse, pause and refresh are in the panel's header ([27](27-plugins.md)). The tree or list and the sort are kept for the next visit. The question before ending a process names the product's own processes (its node, terminal core, `pty-holder`, chat host: ending one can end terminals and agents) and has **Don't ask again**, which turns `monitor.confirmKill` off and says so with **Open Settings** at that setting; with the question off, the kill under the pointer of a row is held ([52](52-ui-components.md)), a click that cannot be held asking instead; ending one of the product's own processes asks whatever the setting. A process's menu also copies its name.
- **Processes selected together** ([52](52-ui-components.md#selection)): a click selects a process and shows its details; Shift takes the rows between, ⌘ (Ctrl elsewhere) adds or removes one, a press dragged over rows sweeps them, ⌘/Ctrl+A takes every row shown, ↑ ↓ Home End move (Shift extends), Escape and a press on the list's empty space clear; a process that exits, or that the search or a fold hides, leaves the selection, which the search field and the actions keep. Several selected show a bar instead of the details: **Copy N Rows** (tab-separated: PID, user, name, CPU, memory and command, the columns' names first), **Terminate N Processes** and **Force Kill N Processes**; a right click on one of them gives these and **Copy N PIDs** on all of them. Ending several never touches PID 1 and is one signal per process, said once by a toast (how many, or which failed). With `monitor.confirmKill` off, the bar's buttons and the menu's items are held ([52](52-ui-components.md#guards)), a press that cannot hold and the menu's Enter asking instead; with it on, or when one of them is the product's own, one question names them (the first five, how many more), the machine and the signal, and the product's own among them. Delete ends the processes selected after that question.
- Polling every `monitor.refreshSeconds` while the card, overlay or Task Manager is open; when closed, the status bar item uses lightweight `?summary=1` sampling at a 10 s minimum cadence and pauses after 30 s while the window is unfocused, resuming immediately on focus or hover; nothing runs on machines while hidden or closed.
- Non-goals: stored history, alerting.

## Design

**Machine side** (`backend/features/monitor/machine.ts`, `machine/linux.ts`, `machine/darwin.ts`), actions of the agent's `plugin` op:

- `metrics`: Linux reads `/proc`, `/sys` (GPUs, hwmon, thermal zones) and `statfs`, NVIDIA GPUs through `nvidia-smi`; macOS computes CPU, load average, total memory and uptime in-process via `node:os` (`cpus()` tick deltas, `loadavg()`, `totalmem()`, `uptime()`, spawning no `top` process) and runs `vm_stat`, `ioreg`, `sysctl vm.swapusage`, `netstat` and `df` without a shell. With `summary: true` (`?summary=1`), Linux skips `/sys` sensor/fan walks and `statfs` mount scans and macOS runs only `vm_stat` and `IOAccelerator` `ioreg`. Without root a Mac reports only its battery's temperature. A hung sensor read leaves a sample without sensors instead of delaying it.
- `processes`: the process table with interval CPU% and, on NVIDIA Linux, GPU memory.
- `signal`: one of `TERM`, `KILL`, `INT`, `HUP`, `STOP`, `CONT` (`machine/signal.ts`), never to `pid <= 1` or the agent itself.

A node shares one sample among its hubs and the hub one among its pages, so rates cover one interval.

**UI** (`web/src/plugins/monitor`): `DashboardCard.tsx`, `StatusItem.tsx` (the status item and the ⌘+hover overlay, which finds sidebar rows by `[data-machine-head]` so `Sidebar.tsx` imports nothing from the plugin) and `TaskManagerPanel.tsx`, a windowed list for thousands of processes.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Always-on streaming from every machine | Wastes ssh bandwidth and CPU on idle machines; polling while visible costs nearly nothing. |
| A third-party metrics library | More dependencies for numbers `/proc`, `/sys` and the macOS tools already give. |

## Failure modes

- Machine offline: `offline` (409); other machines are unaffected.
- No `nvidia-smi` or an unsupported driver: no GPUs; other metrics continue.
- Process gone before a signal: `not_found` (404), shown as a toast.

## Security

`POST /api/m/{id}/p/monitor/signal` is mutating: refused below `operate`, behind the hub's guards, audited as `monitor.signal` with `pid` and `signal`. The agent allows only the six signals and uses no shell ([SECURITY.md](../../SECURITY.md)).

## Testing

- `backend/features/monitor/machine.test.ts`, `machine/parsers.test.ts`, `machine/sensors.test.ts` (parsers, sensor trees in a temporary directory, a hung scan, signal guards); `monitor.test.ts` (routes, guards, audit).
- `web/src/__tests__/monitor.test.ts`: the card, tree, search, overlay and Task Manager (the held kill, Don't ask again and its way back; processes selected by clicks and keys, one question naming several before they end and never PID 1, the product's own always asked about, the menu of several with its held items, the rows copied).
