# backend

The hub and the machine side in TypeScript, built with Bun into one executable per platform: the hub (`serve`, and `desktop` for the desktop app) and, on Linux and macOS, the machine build of its own platform (`node`) ([42](../docs/features/42-typescript-backend.md), [architecture](../docs/architecture.md)).

## Layers

Each layer imports only from the layers before it in this list:

1. `shared/`: what the hub and the machine side share: wire protocols, libraries, state, the coding agents' kinds.
2. `kernel/`: the hub's machinery, no feature.
3. `machine/`: the machine side's machinery: the node, system calls (`sys/`), the terminal core.
4. `plugin-api/` exposes the hub services available to plugin code.
5. The server modules of each package under `../plugins/`.
6. `hosts/` assembles the command line, the shared hub, the desktop stdio multiplexer and the machine build.

Use relative imports into the public modules under `backend/plugin-api/` for hub services. The machine side can use `backend/machine/` and portable modules in `backend/shared/`. It must stay independent of the hub even through shared files and re-exports. The [manifest](../CONTRIBUTING.md#creating-a-plugin) selects which contracts a plugin can import from another on each side. The layer and boundary checks follow those imports, including type dependencies.

Electron imports parts of the hub, so `shared/`, `kernel/`, `plugin-api/`, hub plugins, `hosts/common/` and `hosts/desktop/` use Node's APIs and typecheck under `tsconfig.node.json`. Keep Bun APIs in the machine side, `hosts/bun/` and tests. The backend owns the dependency lockfile and exposes named dependency exports under `shared/vendor/`. The Claude adapter uses a type-only module so the SDK remains outside compiled executables.

## Features

The same executable [builds and manages standalone packages](../docs/reference.md#plugin-packages). The CLI and the running hub share the admission checks and the namespace lock. Keep package parsing free of plugin imports. Only the corresponding execution host loads a module. The hub synchronizes approved machine modules automatically over each node session.

Run `make tokens` at the repository root to assemble [built-in plugins](../docs/features/27-plugins.md) from their manifests. Linked services declare metadata in `hub/declarations.ts` using `declareHub`. Workbench packages put their contributions in `manifest.json` and attach typed codecs with `declareWorkbench`. The build can then inspect the complete API without opening a store or starting a plugin. Use `defineHubPlugin` for core services or `defineExtensionPlugin` for a workspace child, with the same generated manifest and declarations. Submit trusted catalog entries through `hub.plugins.change({ remove, add })`. Await the change before using new bindings and check the [plugin document](../docs/reference.md#hub-plugins) for activation failures or pending replacements. Each activation owns its registrations and work through its context.

Keep the wire schema in `protocol.ts` so the machine handlers (`defineMachine` in `machine/index.ts`) and the hub can share it without importing either implementation. Run `bun run test --plugin git` from this directory for a single plugin or `bun run test` for all backend tests.

## Rules

- Errors are thrown as `Fail(code, status?, message?)`; the router answers `{error: code, message}` and audits the code. Handlers do not write error responses themselves.
- Input is validated where it enters (an HTTP body, an agent's params, a file a user edits) by the schema next to its type; past that, types are trusted.
- No module-level mutable state for configuration: timeouts, paths and clocks are parameters with defaults, which tests override.
- Services take an `AbortSignal`, and what they start ends with it ([AGENTS.md](../AGENTS.md) rule 6).
- JSON on the wire keeps its member names. Optional fields are left out when empty; times are written with `formatRFC3339` (`#shared/lib/times.ts`); bytes are base64.
- Streams: read headers with `Reader` (`#shared/lib/streamio.ts`) and hand the rest on with `release()`. Do not leave a `for await` loop over a stream early, or let one run to the end of a stream you still write to: it destroys the stream (for a yamux stream, a reset).

Commands are in [AGENTS.md](../AGENTS.md#commands); in this package `pnpm test`, `pnpm typecheck` and `pnpm format`. `scripts/build.ts` builds one executable (its header lists its flags).
