# 22 · Terminal protocol for clients

`GET /api/v1/term` is one WebSocket from a client to the hub for every machine's terminals: the terminal core's records and events, each terminal's raw output, and input the client encodes itself ([architecture](../architecture.md#terminals)).

## Context

A client that emulates terminals itself (the web UI, [26](26-web-terminals.md); the Mobile PWA) needs each terminal's raw output, several viewers per terminal, and input it encodes itself. The terminal core provides that per machine ([21](21-terminal-core.md)), but only through the machine's node, and its protocol also runs commands, reads files and stops the server, which clients must not get. Out of scope: emulating terminals in the hub, a layout model in the hub, replacing `/ws`.

## Decisions

### A channel of its own, beside `/ws`

Terminal output is busy; as new message types on `/ws` it would delay machine, settings and agent messages in the shared queue.

### Allowlisted calls, records passed through

Calls pass only an allowlist of terminal and document methods (`backend/features/terminals/allowlist.ts`); anything else, and any call carrying the core's machine-routing parameter `on`, is refused and audited. Passing the core's protocol through was rejected because clients could then call `machine.exec`, `file.*` and `server.stop`. Records and events otherwise pass through unchanged, plus the detected agents ([25](25-agent-detection.md)), so clients follow the core's API as it grows without the hub changing.

### Levels per machine, per message

One channel serves every machine, and a user with a grant on any machine opens it ([08](08-web-access-and-security.md#users-and-authorization)), so the level is asked at each subscription, call, attach and input frame for the machine the message names, never once for the channel. Below `view` nothing of the machine's core is asked; below `operate` the client is a viewer: writes refused, every attach an observer, its subscription passive (it starts no terminal core), and `terminal.read` without history `lines`, since with them herdr-core scrolls a program on the alternate screen for every viewer. A change of the grants applies to open channels at once: what no longer fits the client's level ends, and it attaches anew in the mode it has now.

### One backend per machine

The hub keeps one connection to each machine's core however many clients follow it, so the core sees one viewer per hub, not one per client, and every client sees the same event order; a snapshot and the events after it go out under one lock, so a later subscriber loses or duplicates nothing. The backend disconnects a little after its last subscriber leaves; programs keep running.

### Credit from the drawing client to the program

The client acknowledges bytes it has drawn; the hub forwards that as the core's credit, capped at what it sent, so a client that stops drawing stops the program. Acknowledging the core as soon as the hub read was rejected: a slow client's backlog would queue in the hub. Observers send nothing.

### Passive subscriptions

A client that only reads a machine's terminals (the Mobile PWA reading the layouts of its home list, [53](53-mobile-pwa.md)) subscribes with `passive`: the backend connects only to a core that runs and starts none, telling the subscriber `no_core` meanwhile. Starting a core for every subscription was rejected because a phone reading its home list would start a core on every machine it can see; attaching a terminal brings one up. Subscribing again without `passive` upgrades the subscription, never the other way round. A hub of an earlier release ignores the member and brings the core up as for any subscription, so neither side needs a capability.

### The hub's own observers

A phone's home list hears agents on `/ws`, and its lock-screen notifications need them while it is not connected at all ([53](53-mobile-pwa.md#notifications)). So the hub itself holds the backend of each machine whose terminals a device with an open hublink session, or a phone with an enabled push target, may view (`backend/kernel/devices/watch.ts`), keeping its agent detection without subscribers. Like a passive subscriber it connects only to a core that runs and does not clear a stop from the UI. Rejected: starting cores when machines connect (a long-lived process on machines nobody uses terminals on), and holding every machine's backend while the hub runs (a connection and a detection per machine that nobody needs).

### Typing without sizing

An attach's `cols` and `rows` are the size the viewer sets; 0 × 0 sets none, and the viewer still types. The Mobile PWA attaches so, to show a terminal the desktop sizes without laying its programs out again ([53](53-mobile-pwa.md)).

### The last viewer's stream is parked

A core sets a terminal's size only through streams; without a viewer it jumps to the headless size and full-screen programs lay out twice. So the hub keeps the last size-setting stream of a live terminal attached but unread, owned by no client, until another size-setting viewer attaches, the terminal ends or the backend disconnects. Holding the size by `terminal.run`'s size (it applies only until the first viewer) or by herdr-core's `config.toml` (the user's own file) was rejected.

### Hub-added environment, never secrets

The hub adds the program windows' display variables ([14](14-gui-windows.md)) and the ssh session's to `terminal.run`'s `env`, the display's replacing the client's. Vault variables never go there, because herdr-core persists that environment ([30](30-variable-vault.md)).

### `veldr open` reaches the client that typed

A file `veldr open` names in a terminal ([49](49-terminal-command.md)) goes to the client that typed into that terminal last, or another window of that user, and only to a client that asked for opens; never to another user's.

### The layout document

Clients arrange a machine's terminals in the core's document `layout` (`web/src/workbench/layout.ts`), written with `doc.set` against the version last read, so it is the same in every client of the machine. The hub never writes it; it reads it only to know where sessions are, for collab's tools ([47](47-agent-collab.md)) and the phones' notifications ([53](53-mobile-pwa.md#notifications)).

## Invariants

- Unknown fields and node kinds of the layout document are kept and written back, so a newer client's additions survive an older client's edit; a version 1 document reads as one workspace. The contract is `spec/vectors/layout/*.json`, run by the web tests.
- No snapshot, event or list holds the product's hidden terminals (by reserved name and label together) or another machine's terminals of the core; a call or attach naming one is answered `not_found` and audited.
- Pending attaches and calls per client are bounded.

## Security

Clients get only the allowlisted methods, never the core's exec, file or server methods, and never hidden or other machines' terminals; nothing of a machine whose terminals the user may not view; on a machine where the user is a viewer, no writes, screens without history, and every attach an observer. See the terminal clients rows in [SECURITY.md](../../SECURITY.md).
