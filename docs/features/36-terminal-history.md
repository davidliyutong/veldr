# 36 · Terminal history

What a terminal showed before its terminal core started again, shown above the new shell in the same scrollback.

## Context

A terminal's output lives in its terminal core's memory ([21](21-terminal-core.md)). When the core ends with the machine or is stopped, the page brings the workspaces back as new shells ([33](33-workspace-restore.md)), but what the terminals showed is gone. Terminal output holds secrets.

## Decisions

### Off by default, per machine

Nothing is written unless the user turns `history.capture` on for a machine, since writing terminal output to disk is the user's choice. Turning it off makes the hub ask the machine to clear its snapshots until it succeeds.

### Snapshots on the machine

Only the machine can keep one history across hubs that connect at different times. One writer holds the lease on its [database](38-sqlite-state.md). It enforces retention limits even when a hub asks for more. A snapshot can survive one program replacement.

### A paint, taken unnoticed

A snapshot is the first paint of an observing attach, styled and unnoticed by the program and other viewers; an unchanged screen is detected by a hash of `terminal.read` without history lines, which never scrolls a program (`machine/capture.ts`). Rejected: `terminal.read` text as the snapshot (no styles, and with history lines it scrolls alternate-screen programs for every viewer, AGENTS.md), and recording every byte (a stream per terminal at the busiest program's speed and an ever-growing file).

### Not herdr-core's `restore_screen` alone

It is the user's setting in a file this product does not write, off by default and empty after a power loss. Where herdr-core restored the screen itself, the page shows no snapshot over it.

### Replayed as untrusted output

The snapshot becomes the pane's prelude ([26](26-web-terminals.md)): untrusted output replayed before the stream, then ordinary scrollback. The routes serve it as an attachment with `nosniff`, a sandboxing CSP and `no-store`, never a document of the UI's origin.

### Non-goals

A record of every byte, snapshots while no hub is connected, a separate viewer, and changing herdr-core's configuration.

## Invariants

- Nothing types into, resizes or redraws a terminal to capture it.
- The chat host's hidden terminal is never captured (`hidden`, AGENTS.md).
- Snapshot removal follows [deployment](../deployment.md#remote-resources).
