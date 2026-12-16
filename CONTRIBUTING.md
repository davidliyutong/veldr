# Contributing

Thanks for helping! Issues and pull requests are welcome in English or Chinese (中文也可以). Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

[AGENTS.md](AGENTS.md) is the guide for humans and coding agents alike: the commands, the test groups and the repository's rules. [docs/architecture.md](docs/architecture.md) maps the components.

## Setup

Requirements: Bun 1.4.5, Node.js 22.12+ and pnpm; a C compiler (`cc`) for the tests that build `pty-holder`; on Windows, Git for Windows for its bash. `native/build.sh` fetches and checks the pinned zig and Go itself ([native/README.md](native/README.md)).

```bash
make deps          # the packages of every part, and the pinned native parts
make dev-desktop   # the desktop app on instance dev: the hub from its sources, the UI from Vite
```

Development never touches the state or the terminals of your daily veldr (AGENTS.md rule 1). Local test hosts and paths (`LINUX_TEST_HOST`, `WIN_TEST_HOST`, `WINVM_BASE`, `E2E_CODE_SERVER_SEED`) go into a gitignored `.env` ([`.env.example`](.env.example)); never commit it or keep keys or passwords in it.

The desktop app builds on the system it is for; on Windows, run `scripts/desktop.sh` in Git Bash (the make targets call it). Branch workspaces can live in the ignored `.worktrees/` directory.

## Creating a plugin

Keep an implementation, its translations and its tests together in `plugins/<id>/`. The build discovers every plugin through `manifest.json`. A hub plugin that owns a store worker declares `stateWorker: true` and exports `operations` from `hub/state-worker.ts`. Its input uses the plugin ID as the `kind` discriminant. Use named `@host/` imports for renderer services. Plugin UI tests use `@test/` for shared fixtures. Only Vitest resolves those names. Declare startup dependencies in the manifest, including host injection when needed. Run `make tokens` after changing declarations.

A startup plugin can declare `windowEntry: true` and export `install` from `ui/window.ts` for contributions that must survive disabling the feature. A core plugin can declare `publicContract: true` to expose its import-free `shared/contract.ts` to the renderer under its plugin ID. Keep private types and server behavior outside that file.

Put tests in the owning side’s `__tests__/` directory. Keep cross-side scenarios and shared fixtures under the plugin’s `tests/`. Run `make test TEST_ARGS='--plugin git'` for both sides. From the repository root, run `(cd backend && bun run test --plugin git)` for a plugin’s server tests and `pnpm -C renderer test ../plugins/git/ui/__tests__` for its UI. Use `make test` for the standard suites. A bare `bun test` in the backend only discovers files inside that directory.

For a plugin with offline assets, third-party notices, source transforms or React Compiler support, set `"build": true` in its manifest and default-export a `BuildContribution` from `plugins/<id>/build.ts`. Use a type-only import from `../../renderer/build`. Put shared paths or transforms in import-free modules under that plugin’s `ui/` and use explicit `.ts` extensions. Run `make tokens` and `pnpm -C renderer run build`, then check the packaged assets and `renderer/dist/licenses.md`. The generated build catalog is separate from the code a window loads.

For a custom startup or lazy plugin, put bindable commands in `shortcuts` in its manifest. Keep handlers and panel actions in its UI. Use a host section and an order within it, or declare the plugin’s own `shortcutSection` and translate `command.section.<id>`. Put `command.<id>` in both plugin dictionaries unless the desktop shell already owns its menu title. Use `before` only to retain a position before a host command in that section. See `plugins/browser/manifest.json` for platform defaults. Template panels and simple commands already contribute their shortcuts. Run `bun scripts/dev.ts inventory --command agent.handTo` to trace a binding to the package that supplies it.

Run `bun scripts/dev.ts plugin new panel sample` to preview the paths for a new desktop panel and its status command. Use `command` in place of `panel` for the command alone. Choose an unused lowercase alphanumeric identifier starting with a letter. Add `--write` to create the manifest, source, messages and test. If a write is interrupted, inspect the reported paths before trying again. Existing files are left intact.

Run `make tokens`, then the test printed by the command and `make check`. The test exercises activation and unload. To remove the example, remove only its new directory under `plugins` and run `make tokens` again. The template runs entirely in the renderer.

For `ui: "core"` and `ui: "settings"`, export an `install` function typed as `ResidentInstaller` from the package’s UI entry. Give each registration’s cleanup to `own` immediately so a failed startup or development reload can release it.

After adding or changing a Hub route, run `make tokens && pnpm -C desktop build` before reusing an isolated desktop build. The paired desktop checks its bundled route table before forwarding a request to the Hub.

With `make dev-desktop`, activate the template plugin before editing its panel or command handlers. Keep every declared command in the module when saving. A missing handler leaves the previous set active. A panel that fails to mount falls back to its last working version. After changing a manifest, regenerate with `make tokens` and reload the window.

Use `bun scripts/dev.ts plugin verify --packages` to preview a merge of existing features. With `--run` the command puts LaTeX and Statistics source, translations and tests on separate branches in a temporary Git repository. It builds each branch and both merge orders against the same local source snapshot. Regenerate shared catalogs after combining the package sources. The report compares generated reference tables and route ownership, a compiled Hub without native payloads, and staged desktop files. The Mobile PWA and Cloud Portal runtime files must also remain identical across the four builds. The full renderer digest includes debug source maps.

Use `bun scripts/dev.ts plugin verify` to preview the merge exercise. Run `bun scripts/dev.ts plugin verify --run` from a trusted checkout after installing dependencies. It snapshots local source files, builds the sample panel and command in both orders and checks activation, unload and lazy loading. It also builds the Mobile PWA and Cloud Portal to check that the desktop identifiers stay out of their runtime files. The report on standard output compares generated trees and the UI files staged by `scripts/desktop.sh`. It lists differences in the full build too. Source maps can contain build-specific asset references and are left out of the desktop package. The exercise uses temporary copies with links to the installed dependencies. It neither installs packages nor submits changes.

## Reviewing a change

Run `make guide` for the affected suites and additional integration checks. The guide does not run them. Use `bun scripts/dev.ts inventory` for the static command, backend route, collaboration tool and browser bridge inventories. It includes desktop-local routes, WebSocket events, MCP parameter names and operation categories. A category's eligibility for mobile or view access leaves the caller, resource and handler checks to the running service.

Compare `bun scripts/dev.ts inventory --plugin vscode` with `bun scripts/dev.ts inventory --plugin codestop` to see how a separate cleanup route retains the editor's authorization tag. Use `bun scripts/dev.ts inventory --operation show_sidebar` to review what a desktop launcher can request before changing consent or retry behavior. Both commands run offline and omit the unrelated state scan.

Use `bun scripts/dev.ts inventory --route 'POST /api/m/:id/p/latex/compile'` with a declared method and path. The offline hub reports which feature mounted the route and its default audit events. Inspect the handler for overrides, cancellation and retry semantics.

Use `bun scripts/dev.ts inventory --state chat-revisions` to trace one state owner across packages. Owners declare `// @state id | scope | invalidation | recovery | deletion | authority` once at the source. The inventory distinguishes type references, literal dynamic imports, direct consumers and tests that import the owner or a direct consumer. The full inventory groups declarations, unclassified files and computed imports by directory. Start with `discovery.intersections` for files combining storage or write guards with subscriptions, watches or reconnection. Cancellation, input events and ambiguous change callbacks remain visible in the full list. The `viaHost` entries name plugin consumers one public host module away from an owner. They are candidates because an entry may expose several independent functions. Check computed imports, runtime subscriptions and longer re-export chains manually.

For a renderer change, inspect `bun scripts/dev.ts inventory --state file-placement` and follow its inputs. The `read-owner` and `write-guard` sites identify calls to shared request and confirmation helpers. These calls cannot prove that a caller chose the correct resource key or checked the decision after an await. Test replacement and reconnection.

When a renderer or plugin UI module creates a shared reader, declare its state in that module. Run `bun scripts/dev.ts inventory --readers` to see the source locations checked by `make check`. The compiler follows imported aliases, namespace members, re-exports and direct constant aliases. A matching local method name gives no evidence of a shared reader. Check the listed indirect references for additional consumers. A declaration covers its module, so review which state a call serves when several share that file.

For an individual declaration, run `bun scripts/dev.ts inventory --state mobile-sessions --symbol updateSession`. Plugin UI uses the renderer project, Hub and machine code use backend projects, and shared client packages use their own projects. The pinned TypeScript compiler follows aliases and re-exports inside each listed project in the owner's package. Compare definition locations before combining results for overloaded or unrelated names. A call site tells you where to check write and cancellation behavior. The compiler cannot tell you whether that path ran. Unresolved references and files outside the inventory contribute only to the omitted count. A project that excludes the owner is listed separately.

For shared code, run `bun scripts/dev.ts inventory --state chat-revisions --symbol chatEventOrder --all-projects`. This also opens the other packages' TypeScript projects. A source can participate in several builds, so count unique locations when comparing callers. Direct assignments, compound updates and deletions are labeled separately. Destructuring, computed access, callbacks and calls through aliases may change state even when no direct write appears.

Use `bun scripts/dev.ts inventory --state price-publications --store` to inspect the owner's calls to the shared database and those of its immediate backend importers. The compiler resolves the method declaration, so unrelated objects with the same method names are excluded. Only recognized leading keywords of SQL literals appear. Check dynamic statements, additional statements in the same string and helper functions in the source. An importer can work on several unrelated tables.

For invalidations that a static import cannot explain, put `// @state-input source-id | trigger` below the consuming declaration. The inventory gives a shortest path to each declared source and downstream state. For example, compare `bun scripts/dev.ts inventory --state write-context` with `bun scripts/dev.ts inventory --state terminal-layout` to distinguish a window reconnect from a change of terminal session. The guide separates propagation from files suggested solely by imports or tests. It also flags locations of computed imports for manual inspection.

Use `bun scripts/dev.ts guide --symbol startToken --json` to compare indexed results with lexical matches, including untracked sources. The guide checks the indexed hashes of returned files against local bytes when the index schema is recognized. A match says nothing about missing entries or edges. Add `--index` to compare all TypeScript files scanned by the state inventory in one read transaction. Only a bounded sample of exceptions is printed. The guide never rebuilds the index.

Run `bun scripts/dev.ts test --evidence dist/change.json` to save unit-suite selections, reasons, actual counts, durations and exit codes to a new file. Create the parent directory first. Add `--list` to keep selections without executing tests. A related test prediction can differ from the tests the runner collected. A missing reporter result stays unverified. The guide and changed-test planner share the same separate checks. Neither runs those commands. Each check retains the path that triggered it in JSON. The terminal groups repeated commands.

Put Electron scenarios for one plugin in `plugins/<id>/tests/*.spec.ts`. Import Playwright fixtures and types from `e2e/harness/fixtures.ts`. Run the whole plugin with `make e2e E2E_ARGS='plugins/git/tests/'` or one file with `make e2e E2E_ARGS='plugins/git/tests/git.spec.ts'`. The planner uses the owning directory. Keep shared scenarios in `e2e/tests/` and list the affected plugins on the first line, for example `// @covers-plugin files git`. Keep platform prerequisites in the scenario.

Use `bun scripts/dev.ts dataset --list --json` to inventory all declared sources without fetching data or running tests. The `provider-models` entry has no shared baseline or version. Its replay uses fake endpoints and a temporary registry. The `subscription-gates` digest covers the compiled isolation tier, minimum version and verification flag of each supported CLI. It never probes an installed agent.

Use `bun scripts/dev.ts dataset pricing --list` or `bun scripts/dev.ts dataset model-catalog --list` to see the baseline, owner, direct imports and replay tests independently of Git. Omit `--list` to run offline. Catalog replay uses temporary keys and local fixtures. Checking the live catalog stays with the authorized dependency manager. For prices, `--online` compares public candidates without writing the table. Exit 1 requests review and exit 2 indicates a collection failure. Add `--json` for a machine-readable record on stdout, with the child’s output on stderr.

Keep reference data declarations beside their parser as `<module>.dataset.json` in `backend/shared/` or the owning plugin’s `hub/`, `shared/` or `machine/` directory. Name existing backend tests for failure and consumption, and supply a version resolver in `scripts/dev-datasets.ts`. The repository check requires a single owner for JSON snapshots in `spec/pricing/` and `spec/datasets/`. It follows literal TypeScript imports. Computed file access and model rules embedded in code need review.

To inspect a saved public candidate without fetching it again, run `bun backend/scripts/pricecheck.ts --src FILE --json`. A review report retains the digest and classification of each supported key. Treat candidate differences as leads for checking the provider’s published prices. The report keeps comparable candidate rates in USD per token. Its differences use USD per million tokens. A maximum input discrepancy is a prompt to verify the context window separately.

To reject a candidate finding after verification, copy only `dataset`, `key`, `kind` and `digest` from `review.pending` into a new object in `backend/scripts/price-decisions.json` under `decisions`. Add `"decision": "rejected"`, a nonempty `reason` citing the evidence, and UTC timestamps `reviewedAt` and `revisitAt` such as `2026-12-01T00:00:00Z`. Submit the record for review. Replace a prior record when extending its deadline. Remove obsolete decisions when their evidence no longer applies. An accepted change goes through the price table and signing process.

Run `make e2e E2E_ARGS='tests/plugin-hmr.spec.ts'` to exercise the desktop development proxy in an isolated instance. It serves a temporary copy of the renderer through Vite and changes the whiteboard sidebar, its command and the Markdown editor preview. Edit the preview body in `plugins/mdpreview/ui/previewBody.tsx` to replace it without recreating the source editor. The test injects a bad export and a first-render exception, then checks the retained document, active subscriptions and command behavior after recovery. It leaves the checked-out sources alone.

Use `make playground PLAYGROUND_ARGS=--check` to exercise the synthetic UI samples without connecting a hub. The launcher uses Chrome on macOS when available or Playwright’s Chromium. Install the latter on a Linux test runner with `pnpm -C e2e exec playwright install --with-deps chromium`. The Ubuntu end-to-end job checks the extended matrix and keeps the synthetic `ui-playground` report and images for seven days. Missing Chinese glyphs invalidate text measurements. Review any partial touch results separately. Run `make playground PLAYGROUND_ARGS="--check --extended --evidence"` for scaled viewports and synthetic captures in `dist/playground/`. The geometry report in `report.json` records a replay command per sample, for example `make playground PLAYGROUND_ARGS="--case zoom150 --scene menu"`. A run replaces the report and the images for the selected samples. Use `make playground` alone and open the printed URL to change scenes, split the viewport, resize either sample or change the language, theme, density, scale and motion. Copy link preserves the panel widths for another run on that server. Interactive scale is a preview. Automated checks use a dedicated browser viewport and device scale. Use `make playground PLAYGROUND_ARGS="--extended --save before"` to capture a new local baseline in `dist/playground/baselines/before/`. Existing baseline directories are never replaced. Run `make playground PLAYGROUND_ARGS="--extended --compare before"` to capture current results and compare the same synthetic scenes. A changed image includes the count and bounding rectangle of changed device pixels for review. Browser, platform, font or viewport mismatches make a sample unavailable for comparison. Geometry failures remain independent of pixel differences. Keep the baseline directory until the review is finished and remove only that directory when it is no longer needed. The touch scene compares event handling with an ordinary paragraph. If the browser cannot create a native text selection in either, the report marks that check partial.

On macOS with screen capture permission already granted, run `E2E_WINDOW_EVIDENCE=1 make e2e E2E_ARGS="plugins/browser/tests/browser.spec.ts -g 'native title markers'"` to compare Electron's page with the system window during material changes. The normal test window briefly becomes faintly visible for each sample. The sampler targets that single window, deletes its temporary image, and reports only counts and replay settings. A skipped capture leaves the compositor unverified.

The desktop test runner discovers `.test.ts` and `.test.tsx` files under `desktop/src/`. For a single file use `pnpm -C desktop test --exact inspection`, or supply the path relative to `src/` without the test suffix for nested files. An exact selection fails if any requested file is missing.

### Inspecting an approved local workspace

Run `make e2e E2E_ARGS='tests/layout-pipe.spec.ts tests/inspection.spec.ts'` for the [launch protocol](docs/reference.md#local-layout-inspection) and the isolated fixture. The launch tests use a private POSIX FIFO to supply stdin because Playwright normally discards the app's input. The tests substitute an answer to the native dialog in the isolated Electron process. They exercise the application code that checks the answer, window and workspace. The ordinary unattended setting cannot approve this dialog.

For a paired main window, add `--layout-paired` at launch and switch to the target hub in the desktop. The same client works for both scopes. A new connection needs new consent.

To exercise a single local screenshot add `--layout-capture`. The extra native prompt controls only the screenshot. The SDK uses `client.capture(target)` and MCP uses `capture_window`.

Frame timing requires the separate native checkbox. Use `client.sample(target)` with the same listed target. The launcher's MCP tool is `sample_frame_timing`. The synthetic fixture exposes only listing and layout. A new desktop inspection operation must have an explicit entry in the shared consent policy and a validated reply shape.

A TypeScript parent that owns a running child launched with `--layout-stdio` can use the client after the user selects **Allow for 60 seconds**. Here `child` is that parent's process handle with both streams piped.

```ts
import { layoutClient, locateView } from './scripts/layout-client.ts';

const client = layoutClient(child.stdout, child.stdin);
try {
  const list = await client.list();
  if (list.ok) {
    const result = await client.read(list.windows[0]!);
    if (result.ok) {
      const explorer = locateView(result, { plugin: 'files', kind: 'panel', panel: 'files' });
      if (explorer.status === 'found') console.log(explorer.rect.width);
      else console.log(explorer.status);
    } else console.log(result.error);
  } else console.log(list.error);
} finally {
  client.close();
  child.stdin.end();
}
```

Handle denials and transport failures explicitly. Never save an entire layout for an assertion that only needs a count. A malformed reply or timeout retires the client so a late response cannot satisfy another request. Use `client.closeReason()` to distinguish these from an operation denied on a live channel.

### Inspecting a synthetic window

Build and exercise the fixture with `make e2e E2E_ARGS='tests/inspection.spec.ts'`. Then run `bun scripts/dev.ts inspect` for a single read or `bun scripts/dev.ts inspect --mcp` for a short-lived stdio server. Use Node with TypeScript stripping, as in the test toolchain. Each invocation creates its own test home and opens an empty terminal. There is no option to select an existing instance or pass input to a window.

For a quick local desktop image, use `bun scripts/dev.ts inspect --capture`. The test process supplies its own home and environment. Paths and machine names remain visible. To write the JSON result's PNG to a new file, pipe it into `node -e "const fs=require('node:fs');fs.writeFileSync('desktop.png',Buffer.from(JSON.parse(fs.readFileSync(0,'utf8')).png,'base64'),{flag:'wx'})"`.

Use `list_fixture_windows` and pass its window and revision to `read_fixture_layout`. The result includes the viewport size and pane bounds in CSS pixels relative to the viewport. A missing or hidden pane has a null rectangle. A change in focus, tab, layout, measured bounds or authorization invalidates the target. The SDK in `e2e/harness/inspection.ts` exposes the same operations as `window.list` and `layout.read`. Issue one SDK read at a time. A concurrent read or a pending call interrupted by revocation returns `unavailable`. Always close a launched fixture in a finally block. The MCP process also ends on EOF or after one minute. The renderer exposes this read only in the E2E build. Browser automation, collaboration, pairing and the production build have no route to it.

### Capturing the synthetic command sample

Run `bun scripts/dev.ts inspect --playground --scene wide --case narrow --interact --action focus --capture` to reproduce the Chinese command hint at phone width. Use the [Playground permissions](docs/reference.md#synthetic-command-inspection) to grant only the access needed. The sample uses the renderer's Vite build and the same Chromium installation as the layout checks. It needs no desktop build. Run `make e2e E2E_ARGS='tests/playground-inspection.spec.ts'` to check the permission combinations and revocation. The TypeScript entry in `e2e/harness/playgroundInspection.ts` returns a request function, an MCP handler and a close method. Always await close in a finally block.

## Subscription CLI acceptance

Ordinary extended runs skip live subscription probes. These probes send synthetic prompts to a provider and can consume quota. Use a disposable OS account, an independent private test home and test credentials only. For one low-effort Codex turn, run the following from `backend/` with a dedicated test login.

```sh
EXTENDED_TESTS=1 AI_VERIFY_CLIS=codex AI_VERIFY_HOME=/absolute/test/home \
  AI_VERIFY_CODEX_SMOKE_MODEL=gpt-5.4-mini bun test ../plugins/chat/machine/__tests__/oneshot-isolation.test.ts
```

This probe asks for a short reply and aborts after 20 seconds. It refuses a substituted model before starting the turn. The CLI and provider control actual token use and internal retries, so this is no hard spending limit. Omitting `AI_VERIFY_CODEX_SMOKE_MODEL` with a selected client runs the full multi-turn isolation suite, including cancellation and timeout cases. Select only the clients being verified. For Pi also provide `AI_VERIFY_PI_MODEL=provider/model`. The test refuses the active login home. Missing clients and missing authentication fail an explicitly requested run. Isolated fake-provider and local protocol tests run separately.

## End-to-end tests

Run `make e2e E2E_ARGS='tests/save-compatibility.spec.ts'` to verify file and staged edits over a paired desktop. To include the refusal path, set `E2E_LEGACY_SAVE_HUB` to the absolute path of a trusted older headless executable without `save.preconditions` that supports the same API and test instance arguments. Only the isolated remote hub uses that executable. The desktop, including its built-in hub, stays on the current build.

Build a test from the fixtures of `e2e/harness/fixtures.ts`, find elements by role and accessible name, and wait on conditions (`expect`, `waitFor`), never on time. Read what a terminal shows with the terminal protocol client (`e2e/harness/term.ts`): the page draws it on a canvas. A failure leaves a trace in `dist/e2e/results/` (`pnpm -C e2e exec playwright show-trace <trace.zip>`).

## Pull requests

- Keep each PR focused; describe the user-visible change and how you tested it (the template asks for this).
- `make check test` must pass; CI (`.github/workflows/ci.yml`) runs them with the extended tests, `make it`, the end-to-end tests, the cross-compiled builds and the desktop app on Linux, macOS and Windows.
- New npm packages of the hub: run `scripts/notices.sh` and commit `THIRD_PARTY_NOTICES.md` (checked by CI); the license must be compatible with MIT.
- Add or update tests with behavior changes, in their group ([AGENTS.md](AGENTS.md#tests-standard-and-extended-by-group)).
- Update the docs in the same PR (AGENTS.md rule 4). Leave [CHANGELOG.md](CHANGELOG.md) alone: it is written when a release is cut ([RELEASING.md](RELEASING.md)), from the pull requests' titles and descriptions, so describe user-visible changes there.
- Read [SECURITY.md](SECURITY.md) before touching the hub's guards, file or socket handling, or anything that downloads or executes.
- Commit messages: `type(scope): subject` in the imperative, the scope the area (`fix(web): …`, `feat(chat): …`, `docs: …`).
