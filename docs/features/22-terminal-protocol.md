# 22 · Terminal protocol for clients

## Context

A client that emulates terminals itself (the browser UI) needs each terminal's raw output, several viewers per terminal, and input it encodes itself. herdr-core provides that per machine ([21](21-terminal-core.md)), but only through the machine's agent, and it can also run commands and read files, which clients must not get.

## Goals / non-goals

Goals: one connection from a client to the hub for every machine's terminals; the terminal core's records and events passed on unchanged (herdr-core's API, which the node's own core serves too, [21](21-terminal-core.md)), so clients follow it as it grows; backpressure from the drawing client to the program; the hub's guards and the users' levels.

Non-goals: emulating terminals in the hub; a layout model in the hub; replacing `/ws`.

## Design

**Endpoint** (`backend/features/terminals/client.ts`): `GET /api/v1/term`, a WebSocket behind the usual guards; messages in [architecture](../architecture.md#terminal-clients--hub-protocol-apiv1term).

**Levels per machine.** One channel serves every machine, and a user with a grant on any machine opens it ([08](08-web-access-and-security.md#users-and-authorization)), so what a client may do is its level on the machine a message names, asked at each `sub`, call, attach and input frame (`backend/kernel/access/caller.ts`), never the request's. Below `view` a `sub` is answered `backend {state: "error", code: "forbidden"}` and kept (served once a grant allows it), and calls and attaches answer `forbidden` (audited as `denied.term`); nothing of the machine's terminal core is asked. Below `operate` the client is a viewer on that machine (below). When the grants, users or tags change, the client re-evaluates what it holds: a stream of a machine it may no longer view, or one that no longer fits its level there (one that types after a downgrade, an observer forced on a viewer after an upgrade), ends as `disconnected`; a subscription it may no longer view gets `backend … forbidden` and nothing more; one with streams that ended is sent the backend's state and `snapshot` again, so the client attaches anew in the mode it has now. Each change is audited as `term.access`.

**Backends** (`backend.ts`, `lifecycle.ts`), one per machine, started by the first `sub {m}`: bring up the terminal core ([21](21-terminal-core.md)), for any subscriber that is not passive (below), subscribe to its events, and send subscribers a `snapshot`, then every `event`, under one lock, so a later subscriber loses or duplicates nothing. Records pass through unchanged, plus detected agents ([25](25-agent-detection.md)): `agent`, `agent_status`, `agent_status_ms` (when the hub saw that status begin) and the agent's session (`agent_session`, `agent_session_source` or `agent_session_status`, [35](35-agent-native-view.md)), each change of them an `agent` event whose `data` has every one of these members, `null` when unknown. 10 s after the last subscriber leaves, the backend disconnects; programs keep running.

**Passive subscriptions** (`sub {m, passive: true}`). A client that only reads a machine's terminals, the Mobile PWA reading the layouts of its home list ([53](53-mobile-pwa.md#sync)), follows the machine as the hub's own observers do (below): the backend connects only to a terminal core that runs and starts none, nor clears a stop from the UI. While none runs, a passive subscriber is told `backend {state: "error", code: "no_core"}` and a `snapshot` of no terminals (its calls answer `unavailable`), and once a core runs (a client that uses the terminals had it brought up, it was started from the UI, or it is found running when asked again: when a client subscribes, the machine connects, or a minute later) it gets `backend` ready, the `snapshot` and the events as any subscriber; a core it connected to it uses as it runs (one of another build is not restarted onto this build's). The same client sending `sub {m}` without `passive` on the machine makes its subscription one that brings the core up (never the other way round). `no_core` reaches passive subscriptions only, and the machine's state shows the backend's only while a client that is not passive follows it or it is connected. A hub of an earlier release ignores the member and brings the core up for the subscription, as for any; a client that does not send it subscribes as before, so neither side needs a capability.

**The hub's own observers** (`Switchboard.observe`, the terminals feature's `observe`). A phone's home list hears its agents on `/ws`, and its lock-screen notifications need them while it is not connected at all, but no phone subscribes to a machine it does not show ([53](53-mobile-pwa.md#sync)). So the hub holds the backend of each machine whose terminals a device with an open hublink session, or a phone with an enabled push target, may view (`backend/kernel/devices/watch.ts`, [53](53-mobile-pwa.md#notifications)): held, it keeps its connection, and the detection of the agents, without subscribers. It connects only to a terminal core that runs (asked with `hc status`, again a minute later while none runs, at once when a client subscribes, the machine connects or a core is started from the UI) and starts none, nor clears a stop from the UI; it shows the machine's terminal core only while connected, and nobody is told why it is not. A client that subscribes to a connection the hub made has the core brought up as its own subscription would (a core of another build restarted onto this build's). One backend per machine whatever the number of observers; let go without subscribers, it disconnects 10 s later, as ever.

**Calls** pass an allowlisted method (`allowlist.ts`):

- reading: `terminal.list`, `terminal.get`, `terminal.read`, `doc.get`, `templates.list`;
- writing (refused below `operate` on the call's machine): `terminal.run`, `terminal.kill`, `terminal.rm`, `terminal.keep`, `terminal.label`, `terminal.interrupt`, `doc.set`.

Anything else, and any call with the core's machine-routing parameter `on`, is refused and audited as `denied.term`. The hub adds the virtual display's ([14](14-gui-windows.md)) and the ssh session's variables to `terminal.run`'s `env` (with the hub-only `gpu`, a GPU's UUID, the display's for a pane on that GPU; stripped like `workspace`); vault variables never go there, since herdr-core persists it ([30](30-variable-vault.md); the node's own core keeps no environment). A viewer's `terminal.read` reaches the core without `lines` (`readScreenOnly`), since with history lines herdr-core scrolls a program on the alternate screen, which every viewer would see.

**Terminals kept from clients**: the product's hidden terminals (the chat host, [37](37-agent-chats.md); by reserved name and label together, since any program can set a label) and other machines' terminals of the core. No snapshot, event or list holds them; a call or attach naming one is answered `not_found` and audited as `denied.term`.

**Streams.** The client sends `ack {s, n}` for bytes it has drawn; the hub forwards it as the core's credit, capped at what it sent, so a client that stops drawing stops the program. Observers (requested, or every attach of a viewer) send nothing. Pending attaches and calls per client are bounded (`busy`).

**Typing without sizing.** An attach's `cols` and `rows` are the size the viewer sets; 0 and 0 set none: both cores leave the terminal's size as it is, also when that viewer types, focuses or is the terminal's only one (the node's own core resizes only for a size, `backend/machine/termcore/server.ts`; herdr-core 0.1.22 was checked to keep it), while it types as any viewer that is not observing. The Mobile PWA attaches so, to show a terminal the desktop sizes without laying its programs out again ([53](53-mobile-pwa.md#size)); it follows the terminal's size by the backend's `size` events. A stream that sets no size counts as one that sets it for the parked stream (below): it takes the parked one's place, and is parked when it leaves last, which keeps the size as it is.

**Files a terminal opens** (`open.ts`, [49](49-terminal-command.md)). A client that shows files sends `opens` once per connection; the hub notes, per stream that may type, when its last input frame came, and sends `open {m, terminal, files}` for `veldr open` in a terminal to the client that typed into it last (or another window of that user), never to a client that did not send `opens`, nor another user's.

**The last viewer's stream** (`backend.ts`). A core sets a terminal's size only through streams; without a viewer it jumps to the headless size, and full-screen programs lay out twice. So the hub keeps the last size-setting stream of a live terminal attached but unread (*parked*, returning no credit, owned by no client) until another size-setting viewer attaches, the terminal ends or the backend disconnects. Why not another way: [26](26-web-terminals.md#alternatives-considered).

**Layout document.** Clients arrange a machine's terminals in the core's document `layout` (`web/src/term/layout.ts`). Written with `doc.set` and the version last read, it is the same in every client of the machine; unknown fields and node kinds are kept and written back, so a newer client's additions survive an older client's edit, and a version 1 document reads as one workspace. Version 2:

- `{"version": 2, "workspaces": […], "selected"}`; a workspace has an `id`, a `name`, the `cwd` new terminals start in, `tabs` and its `selected` tab; a tab a `root` node and its `focused` pane;
- a node is a split `{"split": "horizontal" | "vertical", "ratio", "children": [a, b]}` or a leaf: `{"terminal": address}` (with what restoring its agent needs, [33](33-workspace-restore.md)), `{"code": {"id", "folder"}}`, `{"preview": {"id", "path"}}` or a plugin's `{"view": {"id", "plugin", "kind", …}}`; a view keeps its `id` wherever it moves.

The contract is `spec/vectors/layout/*.json`, run by the web tests.

The hub never writes the layout. It reads it for itself only to know where sessions are: which workspace a terminal is in, for collab's tools ([47](47-agent-collab.md)), and which terminals and chats are in unmuted panes, for the phones' notifications ([53](53-mobile-pwa.md#notifications), `backend/shared/push/layout.ts`). The terminals feature reads a core's document over the backend's connection, or over one of its own that ends with the read while no client follows the machine (`readDoc`), and tells of its changes from that connection's `doc` events (`onDocChange`).

## Alternatives considered

| Option | Why not |
| --- | --- |
| New message types on `/ws` | Busy terminal output would delay machine, settings and agent messages in the shared queue. |
| Passing the core's protocol through | Clients could call `machine.exec`, `file.*` and `server.stop`. |
| Acknowledging the core on read | A slow client's backlog would queue in the hub. |
| One backend connection per client | Each would count as a viewer; one per machine keeps event order identical for all clients. |
| Starting terminal cores when machines connect | Machines nobody uses terminals on would get a long-lived process; the hub's observers only connect to a core that runs. |
| Starting a core for every subscription, a phone's reads too | A phone that reads the layouts of its home list on each connection would start a core on every machine it can see; a passive subscription reads what runs, and attaching a terminal (the phone's terminal page) brings one up. |
| Keeping every machine's backend while the hub runs | A connection and a detection per machine that nobody needs; the hub holds one only while a device that may view its terminals has a session or a phone of such a user has notifications on. |

## Failure modes

- **Machine offline / agent session lost** → `machine_offline` or `disconnected`; streams close; the backend returns with a new snapshot and the UI reattaches ([26](26-web-terminals.md)).
- **Client stops reading** → its send buffer overflows and the connection closes.
- **No subscriber for 10 s** → terminals take the headless size; the next attach resizes once. A backend the hub holds keeps its connection.
- **No terminal core runs for a passive subscriber** → `backend … no_core` and a snapshot of no terminals; nothing is started, and the core is asked again when a client subscribes, the machine connects or a core is started from the UI, else a minute later.

## Security

Clients get only the allowlisted methods, never the core's exec, file or server methods, and never hidden or other machines' terminals; nothing of a machine whose terminals the user may not view; on a machine where it is a viewer (below `operate`, [08](08-web-access-and-security.md#users-and-authorization)) it is refused writes, reads screens without history and observes every terminal it attaches. A change of the grants applies to open channels at once. See the terminal clients rows in [SECURITY.md](../../SECURITY.md).

## Testing

- `backend/features/terminals/*.test.ts`: a scripted core behind a simulated agent (`testing.ts`): calls and audit, credit, viewers, hidden terminals, `the last viewer`, levels per machine and changes of the grants on a live channel (`access.test.ts`), the hub observing a machine (`the hub observes a machine`: its agents on `/ws` without a client, no core started for it, a client then has it brought up, a stop from the UI kept, one backend per machine also after it was removed and added again); `a passive subscription` (no core started, `no_core` with no terminals, a core started later from the UI or by another client reaching it, a core that runs used as it runs, subscribed again without `passive`, a stop from the UI kept); `integration.test.ts` (`make it`) against the node's own core and a real herdr-core, a passive subscription starting no core (the node says none runs) and hearing of one a client brought up, an agent in a terminal no client follows observed for a phone's notifications, a document's `doc.set` among it (its `doc` event `{name, version}` to the machine's clients and the hub's `onDocChange`, a stale version refused).
- `web/src/__tests__/term.test.ts` (the client and every layout vector), `terms.test.ts`.
- `backend/features/terminals/open.test.ts`: which client a terminal's `veldr open` reaches.
