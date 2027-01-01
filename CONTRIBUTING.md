# Contributing

Thanks for helping! Issues and pull requests are welcome in English or Chinese (中文也可以). Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

[AGENTS.md](AGENTS.md) is the guide for humans and coding agents alike: the commands, the test groups and the repository's rules. [docs/architecture.md](docs/architecture.md) maps the components.

## Setup

Requirements: Bun 1.4.5, Node.js 22.12+ and pnpm; a C compiler (`cc`) for native test fixtures; on Windows, Git for Windows for its bash. `native/build.sh` fetches and checks the pinned zig and Rust itself ([native/README.md](native/README.md)).

```bash
make deps          # the packages of every part, and the pinned native parts
make dev-desktop   # the desktop app on instance dev: the hub from its sources, the UI from Vite
```

For the packaged execution path build the core with `make build` and use `make dev-desktop-build`. Each target embeds one compiled host with its workers. Keep service protocols in sync across the [Rust workspace](native/README.md) and the [host](backend/README.md). Use the [isolated packaged tests](e2e/native/README.md) for ownership, upgrade and performance changes.

Development never touches the state or the terminals of your daily veldr (AGENTS.md rule 1). Local test hosts and paths (`LINUX_TEST_HOST`, `WIN_TEST_HOST`, `WINVM_BASE`, `E2E_CODE_SERVER_SEED`) go into a gitignored `.env` ([`.env.example`](.env.example)); never commit it or keep keys or passwords in it.

The desktop app builds on the system it is for; on Windows, run `scripts/desktop.sh` in Git Bash (the make targets call it). Branch workspaces can live in the ignored `.worktrees/` directory.

## Creating a plugin

### Standalone packages

Use the installed executable, or substitute `bun scripts/dev.ts plugin` for `veldr plugin` in a checkout. Run these commands in a scratch directory. The generated project includes TypeScript declarations, a compiler configuration and a working command. It needs no imports from this repository.

```sh
veldr plugin init welcome
veldr plugin keygen publisher.pem
veldr plugin pack welcome --key publisher.pem --out welcome.zip
veldr plugin inspect welcome.zip
veldr plugin install welcome.zip --instance dev
veldr plugin list --instance dev
```

Keep the signing key outside the project, back it up securely and share its public fingerprint separately from the ZIP. Reuse the key for updates. Never put the private key in source control or an SDK. To build unsigned, omit `--key` and use the [unsigned package confirmation](docs/deployment.md#installing-plugins).

In a development desktop using the same namespace, run **welcome · Say hello** in the command palette. Edit `extension/index.ts` and increase `version` in `manifest.json`. Keep the ID unchanged.

```sh
veldr plugin pack welcome --key publisher.pem --out welcome.zip
veldr plugin update welcome.zip --instance dev
veldr plugin uninstall welcome --instance dev
```

Use `tsc -p welcome` for a type check. Packing bundles local imports and installed dependencies. Install dependencies in the standalone project before building. Keep one self-contained ESM output per side and use the [package contract](docs/reference.md#plugin-packages). Remove any unused entry points and their declarations. Review [where each part runs](docs/deployment.md#installing-plugins) before sharing a package.

### Developing a shipped plugin

Run `make plugins-dev` after installing dependencies to build unsigned optional ZIPs in `dist/plugin-test/`. In **Settings › Plugin marketplace › Local & bundled**, add that directory once, then rescan after rebuilding. Bump the plugin version to test an update. This target leaves the application's preinstalled packages alone and ignores release signing credentials.

Generate a standalone TypeScript workspace with `bun scripts/dev.ts plugin sdk /tmp/my-project --id search`. Choose a new output directory. Omit `--id search` for all standalone SDK projects. Build packages with service or desktop entries in the repository because they use host contracts. Run `bash scripts/plugin-assets.sh` first when packaging Chat or VS Code. The directory includes the declarations of the public SDK and each selected project's runtime sources. You can move it outside the checkout. Run `pnpm install --ignore-scripts` there for editor support. Run `pnpm typecheck` to refresh manifest types and check the sources. Pack one project with `veldr plugin pack plugins/search`. The generated workspace does not include the repository’s test fixtures.

Declare required plugins under `dependencies` in `manifest.json`. Use a SemVer range for each ZIP ID and `"*"` for a linked service. The [LaTeX package](plugins/latex/manifest.json) uses both. Keep optional integrations in the service registry. UI ordering alone belongs in `uiRequires`. Test against a separate folder with `veldr plugin source add DIR --instance dev` and `veldr plugin sources --instance dev`.

The [workbench examples](plugins/) exported by this command are independently buildable projects. Copy a whole project directory, including its `package.json`. Update `manifest.json` and the implementation together. Increase the version before replacing the shipped copy. Set `PLUGIN_SIGNING_KEY` to the absolute path of the original signing key for a signed installation. To develop with your own key in a disposable instance, uninstall the shipped plugin in that instance first and use `install` for the first build.

```sh
project=$(mktemp -d)
cp -R plugins/search "$project/search"
# Edit the copied project and increase the version in its manifest.
veldr plugin pack "$project/search" --key "$PLUGIN_SIGNING_KEY" --out my-search.zip
veldr plugin inspect my-search.zip
veldr plugin update my-search.zip --instance dev
```

The packer resolves the [backend SDK](backend/shared/plugins/workbench.ts) and the renderer’s public exports without a sibling checkout. The source manifest supplies the declaration data for both the host and the package. Keep runtime imports within the project or the versioned SDK. For libraries that require local workers or fonts, declare the supported imports under `libraries` and load them through `@host/libraries`. The [PDF project](plugins/pdf/ui/pdfjs.ts) shows how to load its worker on demand. The CLI checks the modules available to the target host. A ZIP update can use those modules without rebuilding the app. Changing the [vendor adapters](renderer/build) or the SDK itself requires a host build.

Use named imports from `lucide-react`. The offline packer includes just the selected icons, including a simple panel's manifest icon. Looking up an arbitrary name in `icons` keeps the whole collection in that ZIP. Repack with the target host's CLI when updating the workbench SDK. In a checkout, run `make tokens` when an import changes which public modules the window loads at startup.

A workspace package declaring `hub.machineState` registers a [machine-removal handler](plugins/whiteboard/hub/machines.ts) inside the first transaction on its private database. Its trigger receives `NEW.machine`. Make cleanup idempotent. The host can deliver a removal before the first activation and after the ZIP has been uninstalled. In a checkout run `make tokens` after editing a descriptor. The standalone compiler reads the source manifest directly.

List each linked project in `linked` in [the distribution file](spec/plugin-distribution.json). A packaged machine service can provide `machine/state-worker.ts` and re-export its `operations` from the machine entry to share its worker with source runs. A repository workbench project joins the release registry automatically. To preinstall it, add its ID to `bundled` in `spec/plugin-distribution.json` and run `make tokens`. Each required package must also be preinstalled. The packer leaves this build choice out of the distribution manifest. Use `hub.defaultOff` for a plugin that starts disabled.

Stage 1 also uses `PLUGIN_SIGNING_KEY` when set. It writes the same ZIPs it embeds to `dist/plugins/`. Use `veldr plugin export ID` for the original ZIP from an installed build. Each machine receives only its selected machine module. See [deployment](docs/deployment.md#installing-plugins) for the desktop trust boundary.

### Built-in source packages

Keep an implementation, its translations and its tests together in `plugins/<id>/`. The build discovers every plugin through `manifest.json`. Keep renderer ordering in `uiRequires`. Use named `@host/` imports for renderer services and `@test/` for shared UI test fixtures. Only Vitest resolves the fixture names.

Put hub metadata in `hub/declarations.ts` so tooling can inspect it without activating the plugin. Use the [public hub modules](backend/README.md#layers) for services. Declare required providers in `hub.requires` and optional providers or extension points in `hub.uses`. Both grant access to the provider’s declared `exports.hub`. For a contract alone, list its provider in `contracts.hub` or `contracts.machine`. Only files exported for that same side are available.

For a workspace extension, set `hub.host` to `"extension"` and use `defineExtensionPlugin`. Keep the machine protocol in the declarations if the extension calls node actions. The hub supplies the machine captured for the request. Only the child loads the implementation.

For device-local work, declare `"extension": true`, export `connect` from `extension/index.ts` and share an import-free `shared/contract.ts`. Use `localExtension` from `@host/extensions` on the workbench side and `RpcPeer` from `@workspace/services/rpc` in the host. Keep DOM operations in the window and seed each new connection before sending deltas. See [Basket](plugins/basket/extension/index.ts).

A plugin that owns a store worker declares `hub.stateWorker: true` and exports `operations` from `hub/state-worker.ts`. Its input uses the plugin ID as the `kind` discriminant. If machine removal must clear persisted data even while the plugin is off, declare `hub.machineState: true` and export `machineState` from `hub/machines.ts`. Its `forget` operation must be safe to repeat after a crash.

Run `make tokens` after editing manifests or declarations. Commit the regenerated `manifest.gen.ts` and `hub-api.json` files with the changes. The [Hub API](docs/reference.md#hub) has one version across the core and plugin snapshots.

A startup plugin can declare `windowEntry: true` and export `install` from `ui/window.ts` for contributions that must survive disabling the feature. A core plugin can declare `publicContract: true` to expose its import-free `shared/contract.ts` to the renderer under its plugin ID. Keep private types and server behavior outside that file.

Put tests in the owning side’s `__tests__/` directory, and keep shared-package unit tests in `packages/<pkg>/__tests__/` (run with `make test TEST_ARGS='--suites packages'` or `pnpm -C renderer test:packages`; never import `renderer/` or `plugins/` there). Keep cross-side scenarios and shared fixtures under the plugin’s `tests/`. Run `make test TEST_ARGS='--plugin git'` for both sides. From the repository root, run `(cd backend && bun run test --plugin git)` for a plugin’s server tests and `pnpm -C renderer test ../plugins/git/ui/__tests__` for its UI. Use `make test` for the standard suites. A bare `bun test` in the backend only discovers files inside that directory.

For a linked feature with offline assets, third-party notices, source transforms or React Compiler support, set `"build": true` in its manifest and default-export a `BuildContribution` from `plugins/<id>/build.ts`. Use a type-only import from `../../renderer/build`. Put shared paths or transforms in import-free modules under that plugin’s `ui/` and use explicit `.ts` extensions. Run `make tokens` and `pnpm -C renderer run build`, then check the packaged assets and `renderer/dist/licenses.md`. The generated build catalog is separate from the code a window loads.

For a custom startup or lazy plugin, put bindable commands in `shortcuts` in its manifest. Keep handlers and panel actions in its UI. Use a host section and an order within it, or declare the plugin’s own `shortcutSection` and translate `command.section.<id>`. Put `command.<id>` in both plugin dictionaries unless the desktop shell already owns its menu title. Use `before` only to retain a position before a host command in that section. See `plugins/browser/manifest.json` for platform defaults. Template panels and simple commands already contribute their shortcuts. Run `bun scripts/dev.ts inventory --command agent.handTo` to trace a binding to the package that supplies it.

Run `bun scripts/dev.ts plugin new panel sample` to preview the paths for a new desktop panel and its status command. Use `command` in place of `panel` for the command alone. Choose an unused lowercase alphanumeric identifier starting with a letter. Add `--write` to create the manifest, source, messages and test. If a write is interrupted, inspect the reported paths before trying again. Existing files are left intact.

Run `make tokens`, then the test printed by the command and `make check`. The test exercises activation and unload. To remove the example, remove only its new directory under `plugins` and run `make tokens` again. The template runs entirely in the renderer.

For `ui: "core"` and `ui: "settings"`, export an `install` function typed as `ResidentInstaller` from the package’s UI entry. Give each registration’s cleanup to `own` immediately so a failed startup or development reload can release it.

After changing a [reserved desktop path](packages/desktop-contract/src/shellPaths.ts) or a route exposed to the isolated VS Code workbench, run `make tokens && pnpm -C desktop build` before reusing an isolated desktop build. The shell uses its bundled rules even when connected to a paired hub.

With `make dev-desktop`, activate the template plugin before editing its panel or command handlers. Keep every declared command in the module when saving. A missing handler leaves the previous set active. A panel that fails to mount falls back to its last working version. After changing a manifest, regenerate with `make tokens` and reload the window.

Use `bun scripts/dev.ts plugin verify --packages` to preview a merge of existing features. Before using `--run`, build the [native helpers and plugin addons](native/README.md#building) with `make native`. The command puts LaTeX and Statistics source, translations and tests on separate branches in a temporary Git repository. It builds each branch and both merge orders against the same local source snapshot. Regenerate shared catalogs after combining the package sources. The report compares generated reference tables and route ownership, the compiled Rust hub and embedded host, exported ZIPs and staged desktop files. The renderer must leave those packages’ implementations out of its linked chunks. The Mobile PWA and Cloud Portal runtime files must also remain identical across the four builds. The full renderer digest includes source maps and the inspection manifest. The report compares manifest entries by key because workers can finish in any order. A final build removes all default ZIP projects from the temporary source tree, type-checks the standalone projects and uses the empty host to pack them again. The installed digests must match the original archives.

Use `bun scripts/dev.ts plugin verify` to preview the merge exercise. Run `bun scripts/dev.ts plugin verify --run` from a trusted checkout after installing dependencies. It snapshots local source files, builds the sample panel and command in both orders and checks activation, unload and lazy loading. It also builds the Mobile PWA and Cloud Portal to check that the desktop identifiers stay out of their runtime files. The report on standard output compares generated trees and the UI files staged by `scripts/desktop.sh`. It lists differences in the full build too. Source maps can contain build-specific asset references and are left out of the desktop package. The exercise uses temporary copies with links to the installed dependencies. It neither installs packages nor submits changes.

## Reviewing a change

Run `make guide` for the affected suites and additional integration checks. The guide does not run them. Use `bun scripts/dev.ts inventory` for the static command, backend route, collaboration tool and browser bridge inventories. It includes desktop-local routes, WebSocket events, MCP parameter names and operation categories. A category's eligibility for mobile or view access leaves the caller, resource and handler checks to the running service.

`make it` checks real packaged host deployment. The extended suite exercises the SSH installer with a small executable. Linux CI selects `make test-databases` (Docker) and full grammar coverage (`make test-grammars`) when their inputs change. `make test-changed` also selects full grammar coverage locally. Use `make test-gui-latency` for the optional display benchmark in Docker.

Use `bun scripts/dev.ts inventory --plugin vscode` to review the editor’s routes, including the stop operation. Use `bun scripts/dev.ts inventory --operation show_sidebar` to review what a desktop launcher can request before changing consent or retry behavior. Both commands run offline and omit the unrelated state scan.

Use `bun scripts/dev.ts inventory --route 'POST /api/m/:id/p/latex/compile'` with a declared method and path. The inventory reads the route owner and default audit events from the declarations. Inspect the handler for overrides, cancellation and retry semantics.

Use `bun scripts/dev.ts inventory --state chat-revisions` to trace one state owner across packages. Owners declare `// @state id | scope | invalidation | recovery | deletion | authority` once at the source. The inventory distinguishes type references, literal dynamic imports, direct consumers and tests that import the owner or a direct consumer. The full inventory groups declarations, unclassified files and computed imports by directory. Start with `discovery.intersections` for files combining storage or write guards with subscriptions, watches or reconnection. Cancellation, input events and ambiguous change callbacks remain visible in the full list. The `viaHost` entries name plugin consumers one public host module away from an owner. They are candidates because an entry may expose several independent functions. Check computed imports, runtime subscriptions and longer re-export chains manually.

For a renderer change, inspect `bun scripts/dev.ts inventory --state file-placement` and follow its inputs. The `read-owner` and `write-guard` sites identify calls to shared request and confirmation helpers. These calls cannot prove that a caller chose the correct resource key or checked the decision after an await. Test replacement and reconnection.

When a renderer or plugin UI module creates a shared reader, declare its state in that module. Run `bun scripts/dev.ts inventory --readers` to see the source locations checked by `make check`. The compiler follows imported aliases, namespace members, re-exports and direct constant aliases. A matching local method name gives no evidence of a shared reader. Check the listed indirect references for additional consumers. A declaration covers its module, so review which state a call serves when several share that file.

For an individual declaration, run `bun scripts/dev.ts inventory --state mobile-sessions --symbol updateSession`. Plugin UI uses the renderer project, Hub and machine code use backend projects, and shared client packages use their own projects. The pinned TypeScript compiler follows aliases and re-exports inside each listed project in the owner's package. Compare definition locations before combining results for overloaded or unrelated names. A call site tells you where to check write and cancellation behavior. The compiler cannot tell you whether that path ran. Unresolved references and files outside the inventory contribute only to the omitted count. A project that excludes the owner is listed separately.

For shared code, run `bun scripts/dev.ts inventory --state chat-revisions --symbol chatEventOrder --all-projects`. This also opens the other packages' TypeScript projects. A source can participate in several builds, so count unique locations when comparing callers. Direct assignments, compound updates and deletions are labeled separately. Destructuring, computed access, callbacks and calls through aliases may change state even when no direct write appears.

Use `bun scripts/dev.ts inventory --state price-snapshots --store` to inspect the owner's calls to the shared database and those of its immediate backend importers. The compiler resolves the method declaration, so unrelated objects with the same method names are excluded. Only recognized leading keywords of SQL literals appear. Check dynamic statements, additional statements in the same string and helper functions in the source. An importer can work on several unrelated tables.

For invalidations that a static import cannot explain, put `// @state-input source-id | trigger` below the consuming declaration. The inventory gives a shortest path to each declared source and downstream state. For example, compare `bun scripts/dev.ts inventory --state write-context` with `bun scripts/dev.ts inventory --state terminal-layout` to distinguish a window reconnect from a change of terminal session. The guide separates propagation from files suggested solely by imports or tests. It also flags locations of computed imports for manual inspection.

Use `bun scripts/dev.ts guide --symbol startToken --json` to compare indexed results with lexical matches, including untracked sources. The guide checks the indexed hashes of returned files against local bytes when the index schema is recognized. A match says nothing about missing entries or edges. Add `--index` to compare all TypeScript files scanned by the state inventory in one read transaction. Only a bounded sample of exceptions is printed. The guide never rebuilds the index.

Run `bun scripts/dev.ts test --evidence dist/change.json` to save unit-suite selections, reasons, actual counts, durations and exit codes to a new file. Create the parent directory first. Add `--list` to keep selections without executing tests. A related test prediction can differ from the tests the runner collected. A missing reporter result stays unverified. The guide and changed-test planner share the same separate checks. Neither runs those commands. Each check retains the path that triggered it in JSON. The terminal groups repeated commands.

Put Electron scenarios for one plugin in `plugins/<id>/tests/*.spec.ts`. Import Playwright fixtures and types from `e2e/harness/fixtures.ts`. Run the whole plugin with `make e2e E2E_ARGS='plugins/git/tests/'` or one file with `make e2e E2E_ARGS='plugins/git/tests/git.spec.ts'`. The planner uses the owning directory. Keep shared scenarios in `e2e/tests/` and list the affected plugins on the first line, for example `// @covers-plugin files git`. Keep platform prerequisites in the scenario.

Use `bun scripts/dev.ts dataset --list --json` to inventory all declared sources without fetching data or running tests. The `provider-models` entry has no shared baseline or version. Its replay uses fake endpoints and a temporary registry. The `subscription-gates` digest covers the compiled isolation tier, minimum version and verification flag of each supported CLI. It never probes an installed agent.

Use `bun scripts/dev.ts dataset model-catalog --list` to see the baseline, owner, direct imports and replay tests independently of Git. Omit `--list` to run offline. Catalog replay uses temporary keys and local fixtures. Checking the live catalog stays with the authorized dependency manager. Add `--json` for a machine-readable record on stdout, with the child’s output on stderr.

Keep reference data declarations beside their parser as `<module>.dataset.json` in `backend/shared/` or the owning plugin’s `hub/`, `shared/` or `machine/` directory. Name existing backend tests for failure and consumption, and supply a version resolver in `scripts/dev-datasets.ts`. The repository check requires a single owner for JSON snapshots in `spec/datasets/` and `plugins/*/data/`. It follows literal TypeScript imports. Computed file access and model rules embedded in code need review.

Test model pricing with small LiteLLM fixtures using `make test TEST_ARGS='--plugin pricing'`. Keep normal tests independent of the public feed. Run `make test-offline` on Linux after changing the fetch path.

Run `make e2e E2E_ARGS='tests/plugin-hmr.spec.ts'` to exercise the desktop development proxy in an isolated instance. It serves a temporary copy of the renderer through Vite and changes the whiteboard sidebar, its command and the Markdown editor preview. Edit the preview body in `plugins/mdpreview/ui/previewBody.tsx` to replace it without recreating the source editor. The test injects a bad export and a first-render exception, then checks the retained document, active subscriptions and command behavior after recovery. It leaves the checked-out sources alone.

Use `make playground PLAYGROUND_ARGS=--check` to exercise the synthetic UI samples without connecting a hub. The launcher uses Chrome on macOS when available or Playwright’s Chromium. Install the latter on a Linux test runner with `pnpm -C e2e exec playwright install --with-deps chromium`. The Ubuntu end-to-end job checks the extended matrix and keeps the synthetic `ui-playground` report and images for seven days. Missing Chinese glyphs invalidate text measurements. Review any partial touch results separately. Run `make playground PLAYGROUND_ARGS="--check --extended --evidence"` for scaled viewports and synthetic captures in `dist/playground/`. The geometry report in `report.json` records a replay command per sample, for example `make playground PLAYGROUND_ARGS="--case zoom150 --scene menu"`. A run replaces the report and the images for the selected samples. Use `make playground` alone and open the printed URL to change scenes, split the viewport, resize either sample or change the language, theme, density, scale and motion. Copy link preserves the panel widths for another run on that server. Interactive scale is a preview. Automated checks use a dedicated browser viewport and device scale. Use `make playground PLAYGROUND_ARGS="--extended --save before"` to capture a new local baseline in `dist/playground/baselines/before/`. Existing baseline directories are never replaced. Run `make playground PLAYGROUND_ARGS="--extended --compare before"` to capture current results and compare the same synthetic scenes. A changed image includes the count and bounding rectangle of changed device pixels for review. Browser, platform, font or viewport mismatches make a sample unavailable for comparison. Geometry failures remain independent of pixel differences. Keep the baseline directory until the review is finished and remove only that directory when it is no longer needed. The touch scene compares event handling with an ordinary paragraph. If the browser cannot create a native text selection in either, the report marks that check partial.

On macOS with screen capture permission already granted, run `E2E_WINDOW_EVIDENCE=1 make e2e E2E_ARGS="plugins/browser/tests/browser.spec.ts -g 'native title markers'"` to compare Electron's page with the system window during material changes. The normal test window briefly becomes faintly visible for each sample. The sampler targets that single window, deletes its temporary image, and reports only counts and replay settings. A skipped capture leaves the compositor unverified.

The desktop test runner discovers `.test.ts` and `.test.tsx` files under `desktop/src/` and `plugins/*/desktop/`. For a single file use `pnpm -C desktop test --exact plugins/inspection/desktop/__tests__/delegation`, or supply a path substring. An exact selection fails if any requested file is missing.

### Inspecting an approved local workspace

Layout inspection lives in `plugins/inspection/`. Run `make e2e E2E_ARGS='plugins/inspection/tests/layout-pipe.spec.ts plugins/inspection/tests/inspection.spec.ts'` for the [launch protocol](docs/reference.md#local-layout-inspection) and the isolated fixture. The launch tests use a private POSIX FIFO to supply stdin because Playwright normally discards the app's input. The tests substitute an answer to the native dialog in the isolated Electron process. The ordinary unattended setting cannot approve this dialog.

A TypeScript parent that owns a running child launched with `--layout-stdio` can use all client operations (`list`, `capabilities`, `read`, `readPaneActivity`, `listPlugins`, `applyPluginSwitch`, `showSidebar`, `sample`, `capture`) after the user confirms **Allow** once (for either the built-in hub or a paired hub). Sharing ends when the user clicks **Stop sharing**, the launch pipes close (the launcher and any process it handed them to are gone), or the window/workspace/hub session ends. Here `child` is that parent's process handle with both streams piped.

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

Build and exercise the fixture with `make e2e E2E_ARGS='plugins/inspection/tests/inspection.spec.ts'`. Then run `bun scripts/dev.ts inspect` for a single read or `bun scripts/dev.ts inspect --mcp` for a short-lived stdio server. Use Node with TypeScript stripping, as in the test toolchain. Each invocation creates its own test home and opens an empty terminal. There is no option to select an existing instance or pass input to a window.

For a quick local desktop image, use `bun scripts/dev.ts inspect --capture`. The test process supplies its own home and environment. Paths and machine names remain visible. To write the JSON result's PNG to a new file, pipe it into `node -e "const fs=require('node:fs');fs.writeFileSync('desktop.png',Buffer.from(JSON.parse(fs.readFileSync(0,'utf8')).png,'base64'),{flag:'wx'})"`.

Use `list_fixture_windows` and pass its window and revision to `read_fixture_layout`. The result includes the viewport size and pane bounds in CSS pixels relative to the viewport. A missing or hidden pane has a null rectangle. A change in focus, tab, layout, measured bounds or authorization invalidates the target. The SDK in `plugins/inspection/tests/harness/inspection.ts` exposes the same operations as `window.list` and `layout.read`. Issue one SDK read at a time. A concurrent read or a pending call interrupted by revocation returns `unavailable`. Always close a launched fixture in a finally block. The MCP process also ends on EOF or after one minute. The renderer exposes this read only in the E2E build. Browser automation, collaboration, pairing and the production build have no route to it.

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
- Monthly Dependabot version PRs to `dev` run lightweight dependency checks. Combine them in an integration PR for the full matrix before merging. Security updates target `main` and run the full matrix.
- New npm packages of the hub: run `scripts/notices.sh` and commit `THIRD_PARTY_NOTICES.md` (checked by CI); the license must be compatible with MIT.
- Add or update tests with behavior changes, in their group ([AGENTS.md](AGENTS.md#tests-standard-and-extended-by-group)).
- Update the docs in the same PR (AGENTS.md rule 4). Leave [CHANGELOG.md](CHANGELOG.md) alone: it is written when a release is cut ([RELEASING.md](RELEASING.md)), from the pull requests' titles and descriptions, so describe user-visible changes there.
- Read [SECURITY.md](SECURITY.md) before touching the hub's guards, file or socket handling, or anything that downloads or executes.
- Commit messages: `type(scope): subject` in the imperative, the scope the area (`fix(web): …`, `feat(chat): …`, `docs: …`).
