# 08 · Remote access, users and authorization

Who can reach a hub, and what each authenticated user and device may do there. The guarantees are in [SECURITY.md](../../SECURITY.md); hublink, pairing and publishing in [46](46-remote-mode.md).

## Context

Whoever can use a hub controls shells on every machine it reaches. Several paired clients (desktop apps, the Mobile PWA) use one hub at once over end-to-end encrypted hublink sessions and share its machines' terminals, layouts and chats. Other local users of the hub host, web pages and the network are not trusted. Password login, reverse-proxy header authentication and external identity providers are non-goals.

## Decisions

### No listener and no pages by default

A headless hub listens only on `<run>/client.sock` (0600 in a 0700 directory); the desktop app's built-in hub talks to its windows over stdio and listens on nothing until an administrator publishes it. The WSS endpoint is the only TCP listener a hub opens, and only by an administrator's `remote.*` setting or an operator's flag. No hub serves pages: the UI is the desktop shell's own. Rejected: a browser WebUI behind a reverse proxy with identity headers, which leaves an unauthenticated loopback TCP surface, needs proxy, origin and secret setup per deployment, and exposes same-origin framing of VS Code.

### Identity only from device keys

A remote request's user and device class come only from its Noise IK session, whose key is registered in the hub's paired devices. No header, flag or peer address vouches for anyone; "on the hub's host" (`sameHost`) is the desktop app's built-in windows only. Those windows are always `admin` whatever the grants, since the app's main process vouches for them.

### Users and authorization

- **Levels** `view` < `operate` < `admin`: `view` reads what the hub shows (terminals observed, screens without history, chats without the agents' standard error), `operate` also changes things, `admin` also administers access, paired devices, AI providers and publishing the hub. A user's level on a resource is the highest of their default level and every grant of theirs or of `*` that matches its tags.
- **Tag-based grants**, so one user can operate some machines and only view others without a role per combination. Machines, workspaces and plugins carry implicit identity tags (`machine:<id>`, `machine:*`, …), workspaces their machine's tags too. Rejected: levels fixed per route kind (a role list); a read-only flag on the command line, which gives every user one level.
- **Grants live in the hub's database**, never on the command line, and a new database grants `*` `admin` on `*`, so a hub of one user works unchanged until an administrator restricts it. Changes apply at once, without a restart, to open pages and channels.
- **Channels that serve several machines are discovery reads.** The terminal protocol, the chats' WebSocket and the pages' `/ws` authorize nothing by the request that opened them: each subscription, call, input frame, command and message is checked against the caller's level and device class on the machine it names, as it happens (`backend/kernel/access/caller.ts`). After an access change each channel re-evaluates what it holds and ends what no longer fits.
- **Device classes.** A `mobile` device gets an allowlist of operation categories (the shell's reads, attention, chats, terminals) and is refused everything else, even as `admin`. Managing a machine (its connection, its terminal core, whose stop ends every program) is never a phone's.
- **What the hub does by itself** (starting a terminal core, history captures, usage refreshes) is the hub's, not a user's, and is not checked.

### Failing closed

- A route of no category is refused to a phone; terminal core methods are an allowlist (`backend/features/terminals/allowlist.ts`). Rejected: a blocklist, which would open every new method by default.
- Grants that cannot be read give remote sessions no level, so every request is refused; the desktop app's windows keep `admin`.
- An owner locked out by grants recovers with `veldr pair` over the local `client.sock`, which restores `owner` as an enabled `admin`; the restricted SSH `veldr dial` never reaches that command.

## Invariants

- Every route the hub serves has an operation category (`backend/kernel/access/target.ts`; `target.test.ts` walks `backend/kernel/ownership.ts`'s table).
- Each feature's tests walk its routes as a viewer (`checkGuarded`, `backend/kernel/testing.ts`), so a mutating route left unguarded fails.
- A message on `/ws` reaches a page only when its caller could read what it is of as a request (`Caller.mayHear` for plugins' messages); a new kind of message needs that check too.
