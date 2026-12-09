# 33 · Workspaces after the terminal core starts again

When a machine's terminal core starts again, every workspace and tab comes back with a shell in its directory, and a coding agent that can resume its conversation comes back in its pane and session.

## Context

A terminal core ([21](21-terminal-core.md)) does not outlive a reboot, a logout that ends the user's processes, or **Stop terminal core…**. The layout document ([22](22-terminal-protocol.md)) survives but names terminals by address, and a page drops terminals that no longer run ([04](04-layout-and-keyboard.md)). The core never reuses an address, gives a `keep: true` terminal whose program was lost with it a new shell at its address and directory, and keeps a finished terminal's record for a day. Any writing client of the machine can write the layout document.

## Decisions

### Restored by the page, not the hub

`web/src/restore.ts` holds the rules over the layout and `TermModel` (`web/src/state/terms.ts`) applies them. Rejected: restoring in the hub, which passes the layout document on unread since it belongs to the clients. Viewers' pages restore nothing.

### Terminals are kept, or replaced by one page

The page starts every terminal with `keep: true`. A terminal that finished because its core or machine ended, or that has no record because the core started empty, keeps its pane: a writing page starts a replacement shell in its directory and swaps the address in the leaf with a versioned `doc.set`; a page whose write lost ends its replacement, so pages converge on one.

### Nothing from the layout runs as a command

- Agents are resumed by typing the agent kind's fixed command from the registry ([35](35-agent-native-view.md)) into the new shell. Rejected: a command stored in the leaf (any writing client would type it into another page's shell), and starting the agent as the terminal's program (the pane would close when the agent exits).
- The leaf remembers the agent and the session only when the machine found it from the agent's own process, never a guess; an agent no longer seen is forgotten after `AGENT_FORGET_MS`, longer than a machine takes to go down, so an agent the user quit is not resumed.
- A session id reaches the command only as a lower-case UUID the machine confirmed for the terminal's directory; otherwise the directory's latest conversation is continued. Rejected: resuming the leaf's session unconfirmed, which could bring back a conversation another client wrote or from another directory.
- The page takes `resume` out of the layout and types only once that versioned write is accepted, so of several pages one types it, and only while the terminal still runs its shell.

### Non-goals

Restarting other programs (rerunning a build, migration or server unasked is not safe), shell history or environment, and the screen's output ([36](36-terminal-history.md)).

## Invariants

- A replacement starts the machine's shell (no `argv`) in the directory the core recorded.
- What the page takes from the layout to type is only an agent id, which selects the registry's command, and a session id as above ([SECURITY.md](../../SECURITY.md), "Terminals and agents restored from the layout document").
