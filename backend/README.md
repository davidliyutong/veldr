# backend

The hub and the machine side in TypeScript, built with Bun into one executable per platform: the hub (`serve`, and `desktop` for the desktop app) and, on Linux and macOS, the machine build of its own platform (`node`) ([42](../docs/features/42-typescript-backend.md), [architecture](../docs/architecture.md)).

## Layers

Each layer imports only from the layers before it in this list:

1. `shared/`: what the hub and the machine side share: wire protocols, libraries, state, the coding agents' kinds.
2. `kernel/`: the hub's machinery, no feature.
3. `machine/`: the machine side's machinery: the node, system calls (`sys/`), the terminal core.
4. `features/`: what the product does, one directory per feature.
5. `hosts/`: the composition roots: `bun/` the command line, `common/` what both hubs compose, `desktop/` the stdio multiplexer shared with the Electron shell, `machine/` the machine side's commands.

A feature imports another only through that feature's wire protocol (`protocol.ts`) or for its types (`import type`): what several features use belongs to a layer before them, and a host only maps a worker's kind to the operations a feature defines beside its store. Tests and their helpers may reach any layer. `scripts/layers.ts` checks both rules (`scripts/check.sh`); its `ALLOWED` names the deliberate exceptions, and `spec/allowlists/backend-layers.json` lists the pre-existing imports that still cross, a list that may only shrink.

`shared/`, `kernel/`, the features' hub side, `hosts/common/` and `hosts/desktop/` use Node's modules only, as the desktop app's Electron (Node) imports parts of them; `tsconfig.node.json` typechecks them with Node's types. `Bun.*` and `bun:*` are used only in `machine/`, `hosts/bun/`, `hosts/machine/`, the features' `machine.ts` and `machine/`, and tests (`scripts/check.sh`). Imports across directories use the package's aliases (`#shared/…`, `#kernel/…`, `#machine/…`, `#features/…`), relative paths within one.

## Features

A feature is a vertical slice; whether it can be switched off is a property of its definition, not a different kind of code. Its directory holds:

- `protocol.ts`: the actions its machine side serves, typed (`defineProtocol`); both sides import it.
- `hub.ts`: `defineFeature`, with a `FeatureContext` of what it may use, never the whole hub.
- `machine.ts` and `machine/`: the handlers of its actions on the machine (`defineMachine`); `hosts/machine/features.ts` lists those the machine build serves.

The web UI's side is `web/src/plugins/<id>`. A feature is exported as a factory whose options are what it needs from outside the kernel (the host's capabilities, paths, timeouts and limits); the host composes them.

## Rules

- Errors are thrown as `Fail(code, status?, message?)`; the router answers `{error: code, message}` and audits the code. Handlers do not write error responses themselves.
- Input is validated where it enters (an HTTP body, an agent's params, a file a user edits) by the schema next to its type; past that, types are trusted.
- No module-level mutable state for configuration: timeouts, paths and clocks are parameters with defaults, which tests override.
- Services take an `AbortSignal`, and what they start ends with it ([AGENTS.md](../AGENTS.md) rule 6).
- JSON on the wire keeps its member names. Optional fields are left out when empty; times are written with `formatRFC3339` (`#shared/lib/times.ts`); bytes are base64.
- Streams: read headers with `Reader` (`#shared/lib/streamio.ts`) and hand the rest on with `release()`. Do not leave a `for await` loop over a stream early, or let one run to the end of a stream you still write to: it destroys the stream (for a yamux stream, a reset).

Commands are in [AGENTS.md](../AGENTS.md#commands); in this package `pnpm test`, `pnpm typecheck` and `pnpm format`. `scripts/build.ts` builds one executable (its header lists its flags).
