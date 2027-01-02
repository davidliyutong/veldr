# AGENTS.md

Instructions for coding agents (and humans) changing this repository. Read [docs/architecture.md](docs/architecture.md) and the relevant [feature design document](docs/features/README.md) before non-trivial changes.

## Principles

These decide between designs. A change that works against them is wrong even when its tests pass.

1. **Architecture before features.** A correct architecture outranks the number of features, and work is measured by what it costs to maintain. Remove the conditions that produce a class of bugs instead of guarding against each one.
2. **Small core, features as plugins.** The core holds only general infrastructure and what plugins need to run. Every feature lives in `plugins/<id>/` and is developed on its own, without edits to shared files, which is where merge conflicts come from. A plugin registers its own extension points (settings, menus, commands, panels). First-party plugins have no private mechanism: a third-party plugin will attach the same way, so add no path that only a built-in can use.
3. **One implementation per meaning.** Each business meaning has one authoritative implementation. What several plugins need moves down into shared infrastructure, and the hub and the UI share contracts and state definitions instead of restating them.
4. **Types carry correctness.** States that exclude each other are one discriminated union, changed only through explicit transition functions kept together, so that an illegal combination cannot be constructed and needs no runtime cross-assertion, guard or defensive test. Dimensions that really are independent stay separate fields: do not over-model.
5. **Delete before adding, reuse before building.** Prefer a mature third-party library to infrastructure of our own. A hand-written schema, decode result, cache or async resource manager needs a better reason than avoiding a dependency. Carry no compatibility with earlier releases except where rule 7 names it.
6. **Simple trust.** No elaborate permission system: every paired device has full access, and a plugin has full access once trusted. Keep the boundaries that matter in practice: device authentication, pairing and revocation, and the chat agents' safety mechanisms.
7. **Less to understand.** The UI shows nothing without a use, asks for no technical concept before the user can act, has no step for a rare or low-value case, and makes the common action direct and what the user expects. The same holds for developers: let the code explain itself.

## Use Codegraph first for code lookup

For code structure, start with the Codegraph MCP server even when other instructions suggest grep or sed: `codegraph_context` for where to start in an area, `codegraph_trace` for how X reaches Y (callbacks and React/JSX included), `codegraph_search` for a definition, `codegraph_callers` / `codegraph_callees`, `codegraph_impact` for what a change affects, `codegraph_explore` for several related symbols in one call, `codegraph_files` for a path. If your client exposes only `codegraph_explore`, ask it the same questions in natural language.

- Run independent lookups in parallel, and read a whole component or section at once. Text tools are for literal text, documentation, function-local variables and files already open.
- When `codegraph status .` reports unresolved references, cross-check empty or sparse relationship results with `rg`. If Codegraph flags files edited since the last index sync, read those files directly.

## What this is

The hub is the server ([Rust service](native/rust/crates/host) with a resident [Bun workspace host](backend/README.md) in one executable per platform): headless (`veldr serve`) or the desktop app's built-in hub (`veldr desktop`), which serves the app's own windows over stdio. Users reach it from paired Electron desktop apps or the Mobile PWA over Noise IK hublink; no hub listens on TCP until explicitly published (the `remote.*` settings). Its state is on its host: what people edit or back up as JSON (settings, keybindings, machines, vault), everything else in SQLite.

Each Linux or macOS machine runs a [Rust node](docs/features/39-nodes.md) reached locally or over SSH. The node starts its [Bun Machine Extension Host](docs/features/42-typescript-backend.md) on demand and can retire it while native services keep running. Check [state ownership](docs/state-ownership.md) before changing a cross-process transition.

The node reaches two independent services. The [terminal core](docs/features/21-terminal-core.md) serves `<run>/hc.sock`. Built-in `termcore` uses one `veldr-holder` in PTY mode per terminal. Adopt a running herdr-core under the [temporary transition rules](docs/features/21-terminal-core.md#removing-herdr-core). The [Chat Host](docs/features/37-agent-chats.md) serves `<run>/chat.sock` and uses one `veldr-holder` in Pipe mode per agent process group.

The UI (`renderer/`, React) is the renderer of the Electron desktop app (`desktop/`), which serves it to its windows itself; it emulates terminals with Ghostty's libghostty-vt as WebAssembly through the hub's terminal protocol (`/api/v1/term`). The Cloud Portal uses `packages/ui` and imports no renderer code. The Mobile PWA consumes the terminal, conversation and session views via workspace packages. Neither the phone nor the desktop shell may import renderer sources, even for types.

## Commands

| Task | Command |
| --- | --- |
| Inspect one state owner, its consumers and tests (`--symbol updateSession` traces one method through aliases) | `bun scripts/dev.ts inventory --state chat-revisions` |
| Preview a built-in panel or command and its tests (`--write` creates the files) | `bun scripts/dev.ts plugin new panel sample` / `bun scripts/dev.ts plugin new command sample` |
| Change guidance and verification obligations, read-only | `make guide GUIDE_ARGS='--files native/veldr-holder/protocol.h --json'` or `bun scripts/dev.ts guide --symbol <name>` |
| Inspect reference data or replay its offline checks (omit `--list`) | `bun scripts/dev.ts dataset model-catalog --list --json` |
| Preview two built-in template builds in both orders (`--run` builds the desktop UI, Mobile and Portal in temporary copies) | `bun scripts/dev.ts plugin verify` |
| Check the UI Playground in isolated Chromium | `make playground PLAYGROUND_ARGS=--check` |
| Install JS deps | `make deps` |
| Unit tests (backend, packages, web, desktop, site, Mobile PWA), every suite, not fail-fast (`TEST_ARGS='--suites ... --retry 1'`) | `make test` |
| Cloud Worker and Cloud Portal unit tests | `make test-cloud` |
| Only the unit tests affected by git-changed files (`CHANGED_ARGS='--list'` / `'--base origin/main'` / `'--evidence dist/change.json'`) | `make test-changed` |
| Live PostgreSQL, MySQL and MongoDB driver integration in Docker | `make test-databases` |
| All highlighting grammars after language or Shiki changes | `make test-grammars` |
| GUI latency measurements in Docker on request | `make test-gui-latency` |
| Extended tests of every suite, `site` and `cloud` included | `make test-extended` |
| All checks, not fail-fast (`CHECK_ARGS='--only ...'`): the rules of `scripts/check.sh` (its header lists them), typecheck and format of every package, the web UI's import cycles | `make check` |
| Regenerate the design tokens' CSS, `spec/generated/registry.json` and the tables of `docs/reference.md`, after editing `spec/tokens.json`, settings, commands or agent kinds | `make tokens` |
| Program windows' integration test against a real Xvfb in Docker | `scripts/gui-it.sh` |
| Packaged SSH deployment and integration tests with a real terminal core (`HC_TEST_BIN` names a herdr-core, else the pinned one is fetched), GUI integration, VS Code's machine side (`E2E_CODE_SERVER_SEED=<dir>` or `IT_WITH_VSCODE=1`) | `make it` |
| Air-gapped Linux hub and SSH deployment, in Docker with Linux native helpers staged | `make test-offline` |
| Linux-specific backend tests in a Linux container (`LINUX_TEST_ALL=1` runs the full backend suite) | `make test-linux` |
| Remote Linux host (KVM/GPU/Docker) of `LINUX_TEST_HOST`: uploads the working tree and runs `SUITE=doctor\|check\|test-linux\|it\|e2e\|ci-e2e\|ci-local\|win-dockur` | `make test-remote` |
| Old kernels and C libraries in disposable VMs and containers, locally or remote (`remote <host>`, `remote -` for `LINUX_TEST_HOST`) | `e2e/machines/machines.py run-matrix <script>` ([its README](e2e/machines/README.md)) |
| Disposable Windows test VMs (`WINVM_BASE`, `--dockur` or `WIN_TEST_HOST`): the Windows hub, web, desktop and packaging checks | `make test-win` |
| Run `.github/workflows/ci.yml` jobs locally via `nektos/act` (`JOB=native\|check\|integration\|desktop\|e2e\|cross-compile\|all`) | `make ci-local` |
| Diagnose the local test, container, VM and CI environment and leftovers | `make test-doctor` |
| Clean test containers, disposable VMs, stale `/tmp/hie-*` homes and test build dirs (`CLEAN_ARGS='--dry-run\|--keep-cache\|--images'`) | `make test-clean` |
| End-to-end tests: the real hub on isolated instances with a fake coding agent, driven through the desktop app's Electron with Playwright, SSH machines in Docker (skipped without Docker; `E2E_REQUIRE_DOCKER=1` fails instead); incrementally builds into `dist/e2e` (`SKIP_BUILD=1` reuses it); on macOS the windows run hidden (`E2E_FOREGROUND=1` shows them) | `make e2e` (`E2E_ARGS='plugins/chat/tests/chat.spec.ts'` for one file) |
| Headless Docker-SSH and multi-version node-upgrade E2E tests in Bun (zero Electron, Playwright, renderer or Xvfb; reuses `dist/e2e` headless artifacts) | `make e2e-headless` |
| Only the E2E specs and headless SSH tests impacted by git-changed files (`CHANGED_ARGS='--list'` / `'--base origin/main'`) | `make e2e-changed` |
| The Cloud, a phone and a hub together, offline in one process; in no other target | `native/build.sh release native && bun test e2e/cloud-mobile.test.ts` |
| Documentation screenshots, English and Chinese pairs ([its README](e2e/screenshots/README.md); `SCREENSHOT_ONLY=overview,git`, `SKIP_BUILD=1`) | `make screenshots` |
| Stage 1 full build into `dist/` (`SKIP_AI_RUNTIME=1` skips the host AI runtime, `SKIP_NATIVE=1` reuses `dist/native`) | `make build` |
| Stage 2 desktop app and installers of this system | `make desktop-app` / `make desktop-dist` |
| macOS: build the `.app` and install it into `/Applications` | `make desktop-install` |
| Isolated desktop development from source on instance `dev`: the hub restarts on `backend/` edits, the UI has HMR, a loopback debugging port serves Playwright's `connectOverCDP` | `make dev-desktop` |
| Isolated desktop development against the Stage 1 build | `make dev-desktop-build` |
| Site Worker and static pages (`site/`) | `make site-dev` / `make site-deploy` |
| Headless hub for development: Stage 1 build, then the compiled hub on instance `dev` | `make dev-hub` |

## Tests: standard and extended, by group

A test stays only while it verifies something no other test does. Write none that repeats another, pins implementation details or patches over an architectural defect: fix the design (principle 4) instead. End-to-end tests are valued most: they verify what the user gets.

Every test belongs to one group, selected by location and name. A plugin's tests live with the plugin in `plugins/<id>/`:

- A plugin: `make test TEST_ARGS='--plugin git'`; server only: `cd backend && bun run test --plugin git`; its web UI: `pnpm -C renderer test git`; its Electron scenarios in `plugins/<id>/tests/*.spec.ts`: `make e2e E2E_ARGS='plugins/git/tests/git.spec.ts'`.
- A kernel part: `bun test kernel/config` (in `backend/`); the machine side: `bun test machine`; the hosts: `bun test hosts`; a shared library: `bun test shared/store`; the build's scripts: `bun test scripts`.
- Shared packages (`packages/<pkg>/__tests__`): `make test TEST_ARGS='--suites packages'` or `pnpm -C renderer test:packages <filter>` (imports nothing from `renderer/` or `plugins/`).
- A web UI area, in `renderer/src/__tests__` or under `plugins/<id>/ui/__tests__`: `pnpm -C renderer test term`.
- The desktop shell, beside its sources in `desktop/src`: `pnpm -C desktop test hub` (no argument: the whole shell).
- The Mobile PWA, one file per area in `mobile/src/__tests__`: `pnpm -C mobile test hubSession` (no argument: the whole PWA).
- Cross-cutting contracts: the wire protocols (`bun test shared/proto`), the agents' kinds and transcripts with the vectors of `spec/vectors` (`bun test shared/agents`, `pnpm -C renderer test:packages transcriptVectors`, the terminal keys' `vt-keys.json` run by `packages/terminal/__tests__/vt.test.ts`).
- Integration (`make it`), end-to-end (`make e2e`) and the machine matrix, each with its own target above.

The hub's tests are `<name>.test.ts` beside their sources. Each group is split into **standard** and **extended** tests:

- **Standard** tests run in `make test`: fast, deterministic, independent of the machine they run on (a temporary `HOME`, no network, no fixed ports, no tools beyond the documented toolchain; a test that needs an optional tool is extended and skips with a reason when it is absent).
- **Extended** tests wait on real time, programs, compiles, Docker or large inputs, or give little benefit for their cost; a test that waits on what runs in the background waits generously and is extended. Mark them with `extended`/`extendedDescribe` of the package's `extended.ts` (in `backend/shared/testdata`, `packages/ui/__tests__`, `renderer/src/__tests__`, `desktop/src`, `mobile/src/__tests__`, `cloud/test`), while the site's tests read `EXTENDED_TESTS` themselves; `EXTENDED_TESTS=1` runs them, also for one file or name.
- Finish a change, then test it: `make check` and `make test-changed` (or the groups it touches). Run `make test` before merging and after a change that crosses groups (a protocol, a shared module), never after each edit. `make it`, `make e2e` and the machine matrix cost minutes and load the machine: run them only for what they cover, the whole set before a release.
- Every test removes the temporary files and directories it made, also when it fails: a hub test makes them with `tempDir` of `backend/shared/testdata/tempdir.ts` or removes them itself in a `finally` or an `afterEach`/`afterAll`.
- The authenticated CLI acceptance probes use only a dedicated disposable account and require explicit selection ([CONTRIBUTING.md](CONTRIBUTING.md#subscription-cli-acceptance)). Keep normal test runs free of real provider requests.
- Never add load (stress tools, busy loops) to the user's machine to provoke a failure; use `.github/workflows/flaky-check.yml` to repeat-hunt flakiness on CI runners.

## Local test environment (`.env`)

Machine-specific test targets and paths (`LINUX_TEST_HOST`, `WIN_TEST_HOST`, `WINVM_BASE`, `E2E_CODE_SERVER_SEED`, …) live in a gitignored `.env` at the repository root, documented in [`.env.example`](.env.example); the test scripts read it themselves.

- Before concluding that a Linux KVM or GPU host, a Windows VM or a `code-server` seed is unavailable, check `.env` (or run `make test-doctor`), then use `make test-remote`, `e2e/machines/machines.py remote -` or `make test-win`.
- Never commit `.env`, and keep SSH private keys outside the repository. In local debugging, paths and host names need no hiding; redact what is really sensitive: values of environment variables, API keys, tokens and passwords.

## Rules

1. **Never touch the user's real instance or terminals.** Experiments, tests and dev servers use `--instance dev` (state in `~/.veldr-dev`, terminal core session `veldr-dev-<host id>`), the integration tests' sessions `veldr-it` and `veldr-it-<host id>` or the end-to-end tests' instances `e2e-<random>` (homes in `/tmp/hie-*`, SSH machines in Docker containers labelled `veldr.e2e`); the desktop app's instance (`desktop`) and the default one are the user's. Stop a terminal core only through its own instance (`veldr node stop --terminal-core --instance dev`, which stops that instance's nodes too, or the dev hub's machine settings), never the user's, and do not attach to the user's terminals.
2. **No hardcoded product name.** Take it from the package's `brand.ts`; `scripts/rename.sh` renames.
3. **All UI text through i18n.** A plugin's messages are in its own `plugins/<id>/ui/i18n/`; the core's in `renderer/src/i18n/en.ts` and `zh-CN.ts`; the UI kit's (`packages/ui/src/ui`, `contextMenu.ts`, `dialogState.ts`) in `packages/ui/src/i18n/kit.en.ts` and `kit.zh-CN.ts` (and shared Cloud account errors in `packages/ui/src/i18n/cloudErrors.ts`), which the renderer, Mobile PWA and Cloud Portal share (a kit message put in `en.ts` is missing there); the desktop shell's in `packages/desktop-contract/src/shell.en.ts` and `shell.zh-CN.ts`; a desktop plugin's native shell messages are in its own `plugins/<id>/desktop/i18n/`; the Mobile PWA's in `mobile/src/i18n/`, the Cloud Portal's in `cloud/web/src/i18n/` (shared session messages live in `packages/session-i18n`). The server returns codes, not prose. Comments, logs and identifiers are English.
4. **Docs move with code, and stay lean.** Documents and comments hold only what the code cannot say: design decisions with their reasons and the alternatives rejected, constraints from outside the code, invariants that are easy to break unknowingly, and what users and operators must do. What the code, its tests or `--help` already state (implementation, mechanisms, fields, defaults, limits, file maps, lists of tests) is not repeated in prose. New or changed flags and endpoints → `docs/reference.md`; protocol or component changes → `docs/architecture.md`; a design decision → the feature's `docs/features/NN-*.md` (a new feature gets a new document following `docs/features/README.md`); operations → `docs/deployment.md`; user-facing summary → `README.md` and `README.zh-CN.md` (same sections). Documents on `main` describe the system as it is: no TODO, TBD or open questions in files or code comments. A design for staged work may describe its goal on its branch, which merges once the code matches the document. Report open items to the user so they are tracked in the issue tracker.
5. **Keep the security guardrails** of `SECURITY.md` ("What the code enforces"): no TCP listener by default, Noise IK device authentication, full access for each paired device until revocation (only the authenticated transport can establish identity), 0700/0600 sockets and directories, verified downloads. Changes here need a test and a note in `SECURITY.md`. Add no permission tiers, scopes or roles on top (principle 6).
6. **Bound remote resources.** Anything started on a machine must have an owner and a way to end (agent exit, idle timeout, explicit stop); anything written to disk needs a retention rule. Document it in `docs/deployment.md#remote-resources`.
7. **Backward compatibility only for herdr-core.** Interoperability with herdr-core and adoption of its running sessions are the one compatibility kept ([21](docs/features/21-terminal-core.md)), and it is temporary: mark such code so that it can be removed at any time. Everything else upgrades together: no fallback for an old path, name, format or protocol version; update callers, generated contracts and documentation in the same change. Reject incompatible operations before writes, and protect authentication, active sessions and persisted user data.
8. **`CHANGELOG.md` changes only in a release**, written by the `release-manager` role ([RELEASING.md](RELEASING.md)).

Specialist roles live in [`.claude/agents/`](.claude/agents/); each file's description says when to use it.

## Gotchas

- Key events in the UI's terminals are encoded by Ghostty's encoder (`packages/terminal/src/vt/input.ts`, `vt/pane.ts`), and a keydown that sent bytes is cancelled; an uncancelled keydown is followed by a keypress and an input event that would send the text again. Any key the UI translates or leaves to the browser needs a row in `spec/vectors/vt-keys.json` with its bytes in each mode.
- Build native helpers with the pinned official Zig and Rust archives ([native/README.md](native/README.md)). `native/scripts/vt.sh` builds native and WebAssembly libghostty-vt from one pin. Update the WASM digest in `backend/scripts/deps.ts` together with changes to that build. The encoder and AI runtime are packaged in their own repositories. A wasm memory buffer may change after any function call, so take views again after each one.
- `gui-helper`'s wire messages with the node are `native/gui-helper/src/proto.zig` and `plugins/gui/machine/helper.ts`, changed together.
- yamux streams support half-close with a five-minute timeout. Use `ChunkWriter` (agentproto) for uploads that expect a reply.
- A coding agent kind is a row of `backend/shared/agents/kinds.ts`, the one list of the agents: no feature keeps its own, each derives it from the row's fields ([35](docs/features/35-agent-native-view.md)). A new kind needs a detector manifest of the same id, then `make tokens`; `kinds.test.ts` and `renderer/src/__tests__/settings/settings.test.ts` say what else is missing. Its argv, environment, session metadata and the one-shot's minimum version stay on the machine's and the hub's side, never in the registry's JSON. `UPDATE_TESTDATA=1 bun test ../plugins/agents/machine/__tests__/detect/detect.test.ts` (or `shared/agents/transcript`) in `backend/` rewrites what the tests expect after a deliberate change; review the diff.
- Chat adapters follow the rules in `plugins/chat/machine/adapter.ts`'s header comment: never write the agents' configuration, end an agent gracefully before any SIGKILL, answer requests they do not serve with "method not found". Codex's app-server schema is pinned in `spec/codex-app-server` (its README says how to move to another version).
- An earlier release's Chat Host can still occupy a hidden terminal. Use `hidden` from `backend/shared/proto/agentproto/hidden.ts` to exclude it from user listings, detection and history. Require both reserved name and label because any program can set a label. Include it when checking whether the legacy core is empty.
- Never call `terminal.read` with `lines` above 0 for a passive subscriber or from a background task: with history lines herdr-core scrolls a program on the alternate screen, which every viewer sees (`termcore` does not, but a machine may still run herdr-core).
- Files many changes touch are laid out so that parallel branches merge: `README.zh-CN.md` has one sentence per line, and enumerations in the docs that grow with features are lists with one item per line.
- macOS limits unix socket paths to 104 bytes; keep socket paths short.
- The hub runs on Windows too, the machine side does not: paths on machines are POSIX (`node:path`'s `posix`), and a hub-side test asserts a file's mode only off Windows.
- A built-in panel or simple command is declared in `plugins/<id>/manifest.json` ([27](docs/features/27-plugins.md)), its implementations in the checked package directories; never register the same id in a host by hand. Custom startup and lazy plugins declare their bindable commands in the manifest's `shortcuts`. Run `make tokens` after changing a descriptor or `spec/languages.json`, and `bun scripts/dev.ts inventory --command <id>` to find a command's owner.
- Bun's unix socket server removes the path it bound when it closes: the machine side binds every socket under a temporary name and renames it into place (`backend/machine/sockets.ts` `listenUnix`); use it, or a closing server removes a socket another node put there.
- The machine side makes no system call through `bun:ffi`: they live in `native/rust/crates/machine-sys` and reach TypeScript through `backend/machine/sys`. macOS refuses `O_NOFOLLOW` beside `O_NOFOLLOW_ANY`.
- UI: draw with the kit of `packages/ui/src/ui` (Tooltip instead of a native `title`) and map states through `ui/status.ts` ([52](docs/features/52-ui-components.md)); the Mobile PWA may import them too. React Aria is imported only inside `packages/ui/src/ui`; an overlay registers in the stack (`useOverlay`) rather than picking a z-index. `renderer/scripts/kitRules.mjs` refuses native titles, hand-written icon buttons and menus, and `flex-wrap` outside the kit's `ui-flow`.
- React Aria, under `NODE_ENV=test`, gives jsdom a landscape `screen.orientation` (its `utils/keyboard`): a test that depends on the screen's orientation sets it itself.
- code-server's webviews need a secure context; test VS Code features on `http://localhost` or HTTPS, not a LAN IP.
