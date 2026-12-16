# AGENTS.md

Instructions for coding agents (and humans) changing this repository. Read [docs/architecture.md](docs/architecture.md) and the relevant [feature design document](docs/features/README.md) before non-trivial changes.

## Use Codegraph first for code lookup

For code structure, start with the Codegraph MCP server even when other instructions suggest grep or sed. Discover the available `codegraph_*` tools through your client. If it exposes only `codegraph_explore`, ask it the same questions in natural language.

| Question | Tool |
| --- | --- |
| Where should I start in this area? | `codegraph_context` |
| How does X reach Y, including callbacks and React/JSX? | `codegraph_trace` |
| Where is X defined? | `codegraph_search` |
| What calls X or what does X call? | `codegraph_callers` / `codegraph_callees` |
| What could a change to X affect? | `codegraph_impact` |
| What do several related symbols implement? | `codegraph_explore` in one call |
| Which files are under a path? | `codegraph_files` |

- Run independent lookups in parallel. Read a whole component or section at once.
- Use text tools for literal text, documentation, function-local variables and files already open.
- When `codegraph status .` reports unresolved references, cross-check empty or sparse relationship results with `rg`. If Codegraph flags files edited since the last index sync, read those files directly.

## What this is

The hub is the server (`backend/`, TypeScript built with Bun into one executable per platform; [its README](backend/README.md)): headless (`veldr serve`) or the desktop app's built-in hub (`veldr desktop`), which serves the app's own windows over stdio. Users reach it from paired Electron desktop apps or the Mobile PWA over Noise IK hublink; no hub listens on TCP until explicitly published (the `remote.*` settings). Its state is on its host: what people edit or back up as JSON (settings, keybindings, machines, vault), everything else in SQLite.

Each machine, the hub's host included, runs a node reached over ssh (the machine side: `backend/machine`, `backend/hosts/machine` and the plugins' `plugins/<id>/machine/index.ts`; Linux and macOS only, [42](docs/features/42-typescript-backend.md)). Its terminals live in a terminal core on `<run>/hc.sock`: by default the node's own (`backend/machine/termcore`, one `pty-holder` of `native/pty-holder` per terminal, so terminals outlive the node), with herdr-core as a fallback that a future release removes (what goes and what stays: [21](docs/features/21-terminal-core.md#removing-herdr-core); build nothing new on it); both speak the hc protocol, and a core that runs is adopted whatever it is. A chat host on each machine, a hidden terminal of that core, runs coding agents headless for the chat panes.

The UI (`renderer/`, React) is the renderer of the Electron desktop app (`desktop/`), which serves it to its windows itself; it emulates terminals with Ghostty's libghostty-vt as WebAssembly through the hub's terminal protocol (`/api/v1/term`). The Cloud Portal uses `packages/ui` and imports no renderer code. The Mobile PWA consumes the terminal, conversation and session views via workspace packages. Neither the phone nor the desktop shell may import renderer sources, even for types.

## Commands

| Task | Command |
| --- | --- |
| Trace a state method through aliases in the owner’s TypeScript projects | `bun scripts/dev.ts inventory --state mobile-sessions --symbol updateSession` |
| Inspect one state owner, its consumers and potential tests | `bun scripts/dev.ts inventory --state chat-revisions` |
| Preview a built-in panel or command and its tests, then add `--write` to create the source files | `bun scripts/dev.ts plugin new panel sample` / `bun scripts/dev.ts plugin new command sample` |
| Read-only change guidance, optional local symbol search and verification obligations | `make guide GUIDE_ARGS='--files native/pty-holder/protocol.h --json'` or `bun scripts/dev.ts guide --symbol <name>` |
| Inspect reference data without a Git diff or replay offline checks | `bun scripts/dev.ts dataset pricing --list --json` or `bun scripts/dev.ts dataset model-catalog --list --json`. Omit `--list` for replay. Only pricing accepts `--online` for network review. |
| Preview two built-in template builds in both orders. Add `--run` to build the desktop UI, Mobile and Portal in temporary copies | `bun scripts/dev.ts plugin verify` |
| Check the UI Playground in isolated Chromium | `make playground PLAYGROUND_ARGS=--check` |
| Install JS deps | `make deps` |
| Unit tests (backend, web, desktop, site, Mobile PWA), running every suite without stopping at the first failure (`TEST_ARGS='--suites ... --retry 1'`) | `make test` |
| Cloud Worker and Cloud Portal unit tests (`cloud/`, `cloud/web/`), non-fail-fast | `make test-cloud` |
| Only the unit tests affected by git-changed files (`CHANGED_ARGS='--list'` / `CHANGED_ARGS='--base origin/main'` / `CHANGED_ARGS='--evidence dist/change.json'` for a new execution report) | `make test-changed` |
| Extended tests of every suite including `site` and `cloud` (below), non-fail-fast | `make test-extended` |
| All checks, run by `scripts/check-all.ts` non-fail-fast (`CHECK_ARGS='--only ...'`): the repository's rules of `scripts/check.sh` (its header lists them), typecheck and format of every package, the web UI's import cycles | `make check` |
| Regenerate the design tokens' CSS and `spec/generated/registry.json` with the settings and commands tables of `docs/reference.md`, after editing `spec/tokens.json`, settings, commands or agent kinds | `make tokens` |
| Program windows' integration test against a real Xvfb in Docker, from any host | `scripts/gui-it.sh` |
| Integration tests with a real terminal core (`HC_TEST_BIN` names a herdr-core, else the pinned one is fetched), GUI integration, VS Code's machine side (`E2E_CODE_SERVER_SEED=<dir>` or `IT_WITH_VSCODE=1`) | `make it` |
| Linux-specific backend tests inside a Linux container from macOS or any Docker host (`LINUX_TEST_ALL=1` runs the full backend suite) | `make test-linux` |
| Remote Linux physical host (KVM/GPU/Docker) of `LINUX_TEST_HOST` in `.env`: uploads the working tree and runs `SUITE=doctor\|check\|test-linux\|it\|e2e\|ci-e2e\|ci-local\|win-dockur` | `make test-remote` |
| Old kernels and C libraries: disposable VMs and containers of old distributions, locally or on a remote KVM/GPU host (`remote <host>`, or `remote -` for `LINUX_TEST_HOST`) | `e2e/machines/machines.py run-matrix <script>` ([its README](e2e/machines/README.md)) |
| Disposable Windows test VMs (`WINVM_BASE`, `--dockur`, or `WIN_TEST_HOST` in `.env`): the Windows hub, web, desktop and packaging checks | `make test-win` |
| Run `.github/workflows/ci.yml` jobs locally via `nektos/act` (`JOB=native\|check\|integration\|desktop\|e2e\|cross-compile\|all`) | `make ci-local` |
| Diagnose the local test/container/VM/CI environment and leftovers | `make test-doctor` |
| Clean test containers, disposable VMs, stale `/tmp/hie-*` homes and test build dirs (`CLEAN_ARGS='--dry-run\|--keep-cache\|--images'`) | `make test-clean` |
| End-to-end tests: the real hub on isolated instances (`e2e-<random>`) with a fake coding agent, driven through the desktop app's Electron with Playwright, SSH machines in Docker (skipped without Docker; `E2E_REQUIRE_DOCKER=1` fails instead); builds into `dist/e2e` (`SKIP_BUILD=1` reuses the build); on macOS the app's windows run hidden and never take focus (`E2E_FOREGROUND=1` shows them) | `make e2e` (`E2E_ARGS='plugins/chat/tests/chat.spec.ts'` for one file) |
| The Cloud, a phone and a hub together, offline in one process (`e2e/cloud-mobile.test.ts`: the local Cloud, a real hub, real WebRTC through this host's `rtc` helper, Noise IK, Cloud pairing, lock-screen notifications through the Cloud's relay, revocation); in no other target | `native/build.sh release rtc && bun test e2e/cloud-mobile.test.ts` |
| Documentation screenshots, English and Chinese pairs ([its README](e2e/screenshots/README.md); `SCREENSHOT_ONLY=overview,git` selects scenes, `SKIP_BUILD=1` reuses the build) | `make screenshots` |
| Stage 1 full build into `dist/` (`SKIP_AI_RUNTIME=1` skips the large host AI runtime, `SKIP_NATIVE=1` reuses `dist/native`) | `make build` |
| Stage 2 desktop app and installers of this system | `make desktop-app` / `make desktop-dist` |
| macOS: build the `.app` and install it into `/Applications` | `make desktop-install` |
| Isolated desktop development from source on instance `dev`: the hub restarts on `backend/` edits, the UI comes from Vite with HMR, and a remote debugging port on loopback serves Playwright's `connectOverCDP` | `make dev-desktop` |
| Isolated desktop development against the Stage 1 compiled build | `make dev-desktop-build` |
| Site Worker and static pages (`site/`) | `make site-dev` / `make site-deploy` |
| Headless hub for development: Stage 1 build, then the compiled hub on instance `dev` | `make dev-hub` |

## Tests: standard and extended, by group

Every test belongs to one group, selected by location and name:

- A plugin: `make test TEST_ARGS='--plugin git'`; server only: `cd backend && bun run test --plugin git`; its web UI: `pnpm -C renderer test git`; its Electron scenarios in `plugins/<id>/tests/*.spec.ts`: `make e2e E2E_ARGS='plugins/git/tests/git.spec.ts'`.
- A kernel part: `bun test kernel/config` (in `backend/`); the machine side: `bun test machine`; the hosts: `bun test hosts`; a shared library: `bun test shared/store`; the build's scripts: `bun test scripts`.
- A web UI area, in `renderer/src/__tests__` or co-located under `plugins/<id>/ui/__tests__`: `pnpm -C renderer test term`.
- The desktop shell, beside its sources in `desktop/src`: `pnpm -C desktop test hub` (no argument: the whole shell).
- The Mobile PWA, one file per area in `mobile/src/__tests__`: `pnpm -C mobile test hubSession` (no argument: the whole PWA).
- Cross-cutting contracts are a group of their own: the wire protocols (`bun test shared/proto`), the agents' kinds and transcripts with the vectors of `spec/vectors` (`bun test shared/agents`, `pnpm -C renderer test transcriptVectors`, the terminal keys' `vt-keys.json` run by the vt tests).
- Integration (`make it`), end-to-end (`make e2e`) and the machine matrix are groups of their own, each with its own target above.

The hub's tests are `<name>.test.ts` beside their sources. Each group is split into **standard** and **extended** tests:

- **Standard** tests run in `make test` and on every change to their group: fast, deterministic, independent of the machine they run on (a temporary `HOME`, no network, no fixed ports, no tools beyond the documented toolchain; an absent optional tool skips with a reason, and the test is extended). Run `make check` and `make test-changed` (or the groups a change touches); run `make test` before merging and after a change that crosses groups (a protocol, a shared module). Do not run the whole suite after each edit.
- **Extended** tests wait on real time, programs, compiles, Docker or large inputs, or give little benefit for their cost; a test that waits on what runs in the background waits generously and is extended. Mark them with `extended`/`extendedDescribe` of `backend/shared/testdata/extended.ts` (hub), `renderer/src/__tests__/extended.ts` (web UI), `desktop/src/extended.ts` (shell), `mobile/src/__tests__/extended.ts` (Mobile PWA) or `cloud/test/extended.ts` (Cloud Worker), while the site's tests read `EXTENDED_TESTS` themselves (`site/src/worker.test.ts`); `EXTENDED_TESTS=1` runs them (one file: `EXTENDED_TESTS=1 bun test <file>`, likewise `pnpm -C renderer test <file>`, `pnpm -C desktop test <name>`, `pnpm -C mobile test <name>`). `make it`, `make e2e` and the machine matrix cost minutes and load the machine: run them only for what they cover, the whole set before a release.
- Every test removes the temporary files and directories it made, also when it fails: a hub test makes them with `tempDir` of `backend/shared/testdata/tempdir.ts` (removed when the run ends, by the preload `backend/bunfig.toml` names) or removes them itself in a `finally` or an `afterEach`/`afterAll`.
- The authenticated CLI acceptance probes use only a dedicated disposable account and require explicit selection ([CONTRIBUTING.md](CONTRIBUTING.md#subscription-cli-acceptance)). Keep normal test runs free of real provider requests.
- Never add load (stress tools, busy loops) to the user's machine to provoke a failure; use `.github/workflows/flaky-check.yml` (`workflow_dispatch` / daily schedule) to repeat-hunt flakiness on CI runners.

## Local test environment (`.env`)

Machine-specific test targets and paths (a Linux KVM/GPU host `LINUX_TEST_HOST`, a Windows host `WIN_TEST_HOST`, a golden Windows disk `WINVM_BASE`, `E2E_CODE_SERVER_SEED`, …) live in a gitignored `.env` at the repository root, documented in [`.env.example`](.env.example); the test scripts read it themselves (`scripts/load-env.sh`).

- Before concluding that a Linux KVM host, GPU host, Windows VM or `code-server` seed is unavailable, check `.env` (or run `make test-doctor`). Use `make test-remote` or `e2e/machines/machines.py remote -` when `LINUX_TEST_HOST` is set, and `make test-win` when `WIN_TEST_HOST` or `WINVM_BASE` is set.
- Never commit `.env`, never print secret values from it, and keep SSH private keys outside the repository.

## Rules

1. **Never touch the user's real instance or terminals.** Experiments, tests and dev servers use `--instance dev` (state in `~/.veldr-dev`, terminal core session `veldr-dev-<host id>`), the integration tests' sessions `veldr-it` and `veldr-it-<host id>` or the end-to-end tests' instances `e2e-<random>` (homes in `/tmp/hie-*`, SSH machines in Docker containers labelled `veldr.e2e`); the desktop app's instance (`desktop`) and the default one are the user's. Stop a terminal core only through its own instance (`veldr node stop --terminal-core --instance dev`, which stops that instance's nodes too, or the dev hub's machine settings), never the user's, and do not attach to the user's terminals.
2. **No hardcoded product name.** Take it from the package's `brand.ts`; `scripts/rename.sh` renames.
3. **All UI text through i18n.** Add the key to `renderer/src/i18n/en.ts` and the translation to `zh-CN.ts`; a plugin's messages are in its own `plugins/<id>/ui/i18n/` instead, the UI kit's (`packages/ui/src/ui`, `contextMenu.ts`, `dialogState.ts`) in `packages/ui/src/i18n/kit.en.ts` and `kit.zh-CN.ts`, which the renderer, Mobile PWA and Cloud Portal share (a kit message put in `en.ts` is missing there), and the desktop shell's (its failures, menus, prompts, dialogs and the titles of its menu's commands) in `packages/desktop-contract/src/shell.en.ts` and `shell.zh-CN.ts`; the Mobile PWA's own in `mobile/src/i18n/en.ts` and `zh-CN.ts`, the Cloud Portal's in `cloud/web/src/i18n/en.ts` and `zh-CN.ts` (shared session messages live in `packages/session-i18n`). The server returns codes, not prose. Comments, logs and identifiers are English.
4. **Docs move with code.** New or changed flags and endpoints → `docs/reference.md`; protocol or component changes → `docs/architecture.md`; a design decision and its reasons → the feature's `docs/features/NN-*.md` (new features get a new document following `docs/features/README.md`); operations → `docs/deployment.md`; user-facing summary → `README.md` and `README.zh-CN.md` (same sections). Documents hold only what the code cannot say: design decisions with their reasons and the alternatives rejected, constraints from outside the code, invariants that are easy to break unknowingly, and what users and operators must do. What the code, its tests or `--help` already state (mechanisms, fields, defaults, limits, file maps, lists of tests) is not repeated in prose. Documents on `main` describe the system as it is: no TODO, TBD or open questions in files or code comments. A design for work done in stages may describe its goal on its branch; the branch merges into `main` once the code matches the document. Report open items to the user so they are tracked in the issue tracker.
5. **Keep the security guardrails** of `SECURITY.md` ("What the code enforces"): no TCP listener by default, Noise IK device authentication, full access for each paired device until revocation (only the authenticated transport can establish identity), 0700/0600 sockets and directories, verified downloads. Changes here need a test and a note in `SECURITY.md`.
6. **Bound remote resources.** Anything started on a machine must have an owner and a way to end (agent exit, idle timeout, explicit stop); anything written to disk needs a retention rule. Document it in `docs/deployment.md#remote-resources`.
7. **Protocol compatibility.** Preserve herdr-core interoperability and adoption of running sessions ([21](docs/features/21-terminal-core.md)). Other interfaces can require coordinated upgrades. Update callers, generated contracts and documentation together. Reject incompatible operations before writes, preserve authentication and protect active sessions and persisted user data.
8. **`CHANGELOG.md` changes only in a release**, written by the `release-manager` role ([RELEASING.md](RELEASING.md)).

Specialist roles live in [`.claude/agents/`](.claude/agents/); each file's description says when to use it.

## Gotchas

- Key events in the UI's terminals are encoded by Ghostty's encoder (`packages/terminal/src/vt/input.ts`, `vt/pane.ts`), and a keydown that sent bytes is cancelled; an uncancelled keydown is followed by a keypress and an input event that would send the text again. Any key the UI translates or leaves to the browser needs a row in `spec/vectors/vt-keys.json` with its bytes in each mode.
- Native code comes from two places ([native/README.md](native/README.md)): helpers of our own in `native/`, built by `native/build.sh` with pinned official zig and Go archives (never a packaged zig, whose builds differ), and packagings of large upstream projects (`veldr-vt`, `veldr-encoder`, `veldr-ai-runtime`) in their own repositories, pinned in `backend/scripts/deps.ts`. `libghostty-vt`'s functions read and write wasm memory, whose buffer may change after any call, so take views again after each one.
- `gui-helper`'s wire messages with the node are `native/gui-helper/src/proto.zig` and `plugins/gui/machine/helper.ts`, changed together when extending the protocol.
- yamux streams cannot be half-closed: use `ChunkWriter` (agentproto) for uploads that expect a reply.
- A coding agent kind is a row of `backend/shared/agents/kinds.ts`, the one list of the agents: no feature keeps its own, each derives it from the row's fields ([35](docs/features/35-agent-native-view.md)). A new kind needs a detector manifest of the same id, then `make tokens`; `kinds.test.ts` and `renderer/src/__tests__/settings/settings.test.ts` say what else is missing. Its argv, environment, session metadata and the one-shot's minimum version stay on the machine's and the hub's side, never in the registry's JSON. `UPDATE_TESTDATA=1 bun test ../plugins/agents/machine/__tests__/detect/detect.test.ts` (or `shared/agents/transcript`) in `backend/` rewrites what the tests expect after a deliberate change; review the diff.
- Chat adapters follow the rules in `plugins/chat/machine/adapter.ts`'s header comment: never write the agents' configuration, end an agent gracefully before any SIGKILL, answer requests they do not serve with "method not found". Codex's app-server schema is pinned in `spec/codex-app-server` (its README says how to move to another version).
- A terminal the product runs for itself (the chat host) is hidden by its reserved name and label together (`hidden` of `backend/shared/proto/agentproto/hidden.ts`): anything that walks a terminal core's terminals (the hub's terminal protocol, agent detection, terminal history) skips it with that function, never by the label alone, which any program can set.
- Never call `terminal.read` with `lines` above 0 for a passive subscriber or from a background task: with history lines herdr-core scrolls a program on the alternate screen, which every viewer sees (the node's own core does not, but a machine may still run herdr-core).
- Files many changes touch are laid out so that parallel branches merge: `README.zh-CN.md` has one sentence per line, and enumerations in the docs that grow with features are lists with one item per line.
- macOS limits unix socket paths to 104 bytes; keep socket paths short.
- The hub runs on Windows too, the machine side does not: paths on machines are POSIX (`node:path`'s `posix`), and a hub-side test asserts a file's mode only off Windows.
- A built-in panel or simple command can use `plugins/<id>/manifest.json` ([27](docs/features/27-plugins.md)). Keep its implementations in the checked package directories. Run `make tokens` after changing a descriptor or `spec/languages.json`. Do not register the same id in a host by hand. Custom startup and lazy plugins declare their bindable commands in the manifest’s `shortcuts`. Run `bun scripts/dev.ts inventory --command <id>` to find the owner.
- Bun's unix socket server removes the path it bound when it closes: the machine side binds every socket under a temporary name and renames it into place (`backend/machine/sockets.ts` `listenUnix`); use it, or a closing server removes a socket another node put there.
- The machine side calls no variadic C function through `bun:ffi` (on macOS/arm64 their arguments go on the stack): `fs.openSync` passes `open`'s flags (`O_NOFOLLOW_ANY` without `O_NOFOLLOW`, which macOS refuses beside it), and Linux's system calls without a fixed-argument wrapper go through `syscall(2)` with integer arguments only (`backend/machine/sys`).
- UI: draw with the kit of `packages/ui/src/ui` (IconButton, ActionBar, PanelHeader, Dropdown/Select, List/Tree/Table, Menu, Popover, HoverCard, Dialog, NoticeBar, Empty/Error states, Tooltip instead of a native `title`) and map states through `ui/status.ts` ([52](docs/features/52-ui-components.md)); the Mobile PWA may import them too. React Aria is imported only inside `packages/ui/src/ui`; an overlay registers in the stack (`useOverlay`) rather than picking a z-index. `renderer/scripts/kitRules.mjs` refuses native titles, hand-written icon buttons and menus, and `flex-wrap` outside the kit's `ui-flow`.
- React Aria, under `NODE_ENV=test`, gives jsdom a landscape `screen.orientation` (its `utils/keyboard`): a test that depends on the screen's orientation sets it itself.
- code-server's webviews need a secure context; test VS Code features on `http://localhost` or HTTPS, not a LAN IP.
