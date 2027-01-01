# 36 · Terminal history

What a terminal showed before its terminal core started again, shown above the new shell in the same scrollback.

## Context

A terminal's output lives in its terminal core's memory ([21](21-terminal-core.md)). When the core ends with the machine or is stopped, the page brings the workspaces back as new shells ([33](33-workspace-restore.md)), but what the terminals showed is gone. Terminal output holds secrets.

## Decisions

### Off by default, per machine

The terminal plugin owns capture, recovery and the settings page. Nothing is written unless the user turns `history.capture` on for a machine, since writing terminal output to disk is the user's choice. Turning it off makes the hub ask the machine to clear its snapshots until it succeeds.

### Snapshots on the machine

Only the machine can keep one history across hubs that connect at different times. One writer holds the lease on its [database](38-sqlite-state.md). It enforces retention limits even when a hub asks for more. A snapshot can survive one program replacement.

### A paint, taken unnoticed

A snapshot is the first paint of an observing attach, styled and unnoticed by the program and other viewers; an unchanged screen is detected by a hash of `terminal.read` without history lines, which never scrolls a program (`machine/capture.ts`). Rejected: `terminal.read` text as the snapshot (no styles, and with history lines it scrolls alternate-screen programs for every viewer, AGENTS.md), and recording every byte (a stream per terminal at the busiest program's speed and an ever-growing file).

When a full-screen program is active, the built-in core archives the underlying shell before the alternate screen. Both must remain readable in a single scrollback after that program is gone.

### Not herdr-core's `restore_screen` alone

It is the user's setting in a file this product does not write, off by default and empty after a power loss. Where herdr-core restored the screen itself, the page shows no snapshot over it.

### Replayed as untrusted output

The pane parses this untrusted prelude in isolation and imports only [scrollback](26-web-terminals.md). Live PTY checkpoints stay in memory and never replace this opt-in archive. The routes serve saved output as an attachment with `nosniff`, a sandboxing CSP and `no-store`.

### Non-goals

A record of every byte, snapshots while no hub is connected, a separate viewer, and changing herdr-core's configuration.

## Invariants

- Nothing types into, resizes or redraws a terminal to capture it.
- A legacy chat host's hidden terminal is never captured (`hidden`, AGENTS.md).
- Snapshot removal follows [deployment](../deployment.md#remote-resources).
