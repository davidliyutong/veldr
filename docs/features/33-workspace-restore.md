# 33 · Workspaces after the terminal core starts again

## Context

A reboot, logout or explicit stop can end terminal programs while the [layout document](22-terminal-protocol.md#the-layout-document) still names their addresses. The page can restore a shell and resume a conversation. Arbitrary programs may have side effects and must never restart from saved layout text.

## Decisions

### Restoring the layout

The page owns the layout and resolves conflicts through versioned writes. The [terminal core](21-terminal-core.md) can supply a replacement shell for a kept terminal at its original address. An [offline transition](21-terminal-core.md#offline-transition) preserves layout references and reserves those addresses, even when their programs have gone.

When the core has no live replacement, several pages can start one concurrently. A confirmed layout write adopts the shell it names, even if a later edit removes its pane. A losing page can close only its own replacement while the original process identity still matches.

An acknowledgement without a usable revision leaves the write outcome uncertain. Seeing the same revision again cannot authorize another automatic launch or the destruction of the replacement. Leave it available to reopen until a later revision settles ownership.

### Identifying a replacement shell

Explicit closure belongs to the original program. Preserve the holder's exit record if the final database write fails so a later node can reconcile the outcome. Older nodes cannot interpret pending closure records. Complete active closes before downgrading.

A reused pane or PID cannot establish continuity. Mark a replacement when the core reports it or the page substituted the address. Preserve the user's pane name and clear the previous program's title. A missing marker can mean the core lacked the evidence. Dismissing the notice affects only that program in the mounted pane.

### Nothing from the layout runs as a command

A shared layout can contain another client's edits. Choose commands only from the [agent registry](35-agent-native-view.md#one-registry-of-agent-kinds). Remember sessions identified by the process and allow a brief absence during shutdown. Forget an agent that stays gone so an ordinary quit does not cause a restart.

A replacement shell offers the last confirmed session as a choice. A saved ID cannot prove which conversation was active when observation ended. A user can also choose a session in that directory or start a new one. A failed lookup leaves the shell available. Never substitute a directory’s latest conversation.

Only an explicit selection, transfer or confirmed program restart requests a resume. Validate the ID for its agent and check the transcript and directory on the machine before claiming it. End the previous writer before submitting the command.

Claim the resume request through a versioned layout write before typing so only one page can submit it. Recheck the original program and foreground process before submitting. [Terminal history](36-terminal-history.md) can explain previous output but supplies no input.

See [terminal safeguards](../../SECURITY.md#terminals-and-program-windows) for the trust boundary.
