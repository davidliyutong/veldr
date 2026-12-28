// Shared by the developer guide and unit-test planning. These are
// review obligations only. The unit runner never evaluates a command.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pluginClientSource, pluginScenario, rendererBuild } from './lib/workspace.mts';
import { datasetDeclarations, datasetInputs } from '../backend/scripts/datasets.ts';
import { databaseInput, grammarInput } from './test-inputs.ts';
import { REPO_ROOT } from './lib/runner-utils.ts';

function pluginId(path: string) {
  return /^plugins\/([a-z][a-z0-9]*)\//.exec(path)?.[1];
}

const sharedScenario = /^e2e\/tests\/[a-z][a-z0-9-]*\.spec\.ts$/;
function scenarios(root: string, dir: string) {
  const folder = join(root, dir);
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => dir + '/' + entry.name)
    .filter((path) => pluginScenario(path) || sharedScenario.test(path));
}

function desktopPluginScenarios(root: string) {
  const pluginsDir = join(root, 'plugins');
  if (!existsSync(pluginsDir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    if (!existsSync(join(pluginsDir, entry.name, 'desktop'))) continue;
    out.push(...scenarios(root, 'plugins/' + entry.name + '/tests'));
  }
  return out.sort();
}

export function pluginImpact(files: string[], root = REPO_ROOT) {
  const paths = new Map<string, string[]>();
  for (const file of files) {
    const id = pluginId(file);
    if (!id || id === 'platform') continue;
    const inputs = paths.get(id) ?? [];
    inputs.push(file);
    paths.set(id, inputs);
  }
  if (!paths.size) return [];
  const specs = new Map([...paths.keys()].map((id) => [id, scenarios(root, 'plugins/' + id + '/tests')]));
  for (const path of scenarios(root, 'e2e/tests')) {
    const header = readFileSync(join(root, path), 'utf8').split('\n', 1)[0]!.trim();
    const declared = /^\/\/ @covers-plugin ([a-z][a-z0-9]*(?: [a-z][a-z0-9]*)*)$/.exec(header)?.[1];
    for (const id of new Set(declared?.split(' '))) specs.get(id)?.push(path);
  }
  return [...paths]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, inputs]) => {
      const manifest = 'plugins/' + id + '/manifest.json';
      const integration = 'plugins/' + id + '/tests/integration/integration.test.ts';
      return {
        id,
        inputs: inputs.sort(),
        manifest: existsSync(join(root, manifest)) ? manifest : null,
        integration: existsSync(join(root, integration)) ? integration : null,
        scenarios: (specs.get(id) ?? []).sort(),
      };
    });
}

const usage = 'plugins/usage/tests/usage.spec.ts';

const pluginLifecycle = (file: string) => /^renderer\/src\/plugin-host\/(?:catalog|hot|registry|subscriptions|lazy)\.ts$/.test(file);

const playgroundSample = (file: string) => file.startsWith('scripts/lib/playgroundSample.');

export const playgroundSource = (file: string) =>
  playgroundSample(file) ||
  file.startsWith('renderer/src/pages/playground') ||
  file.startsWith('renderer/scripts/playground') ||
  file === 'renderer/playground.html';

export function guidance(files: string[], root = REPO_ROOT, plugins = pluginImpact(files, root)) {
  const checks: {
    path: string;
    command: string;
    reason: string;
    status: 'not-run';
  }[] = [];
  const datasets = files.some((file) => file.startsWith('backend/shared/') || file.startsWith('plugins/') || file.startsWith('spec/'))
    ? datasetDeclarations(root)
    : [];
  const seen = new Set<string>();
  const add = (path: string, command: string, reason: string) => {
    const key = JSON.stringify([path, command]);
    if (seen.has(key)) return;
    seen.add(key);
    checks.push({ path, command, reason, status: 'not-run' });
  };
  const addScenario = (path: string, scenario: string) => {
    // A shared scenario and a plugin can both use the same filename.
    const command = "make e2e E2E_ARGS='" + scenario + "'";
    if (scenario === usage) {
      add(path, command, 'Verify offline subscription controls and session costs in the desktop app against the headless hub.');
    } else {
      add(path, command, 'Run the isolated desktop scenario. Review the fixture requirements in ' + scenario + '.');
    }
  };
  for (const file of files) {
    if (pluginScenario(file)) continue;
    if (grammarInput(file)) add(file, 'make test-grammars', 'Verify every grammar with the highlighter used by the clients.');
    if (databaseInput(file)) add(file, 'make test-databases', 'Exercise the database drivers against disposable Docker servers.');
    if (file.startsWith('native/veldr-holder/') || file.startsWith('native/termcore/') || file.startsWith('backend/machine/termcore/'))
      add(
        file,
        'cd backend && EXTENDED_TESTS=1 bun test machine/termcore',
        'Verify live adoption, holder HELLO and persistent exit records on Linux and macOS.',
      );
    if (file === 'e2e/cloud-mobile.test.ts' || file.startsWith('native/rust/'))
      add(
        file,
        'native/build.sh release native && bun test e2e/cloud-mobile.test.ts',
        'Pairing, WebRTC and revocation are outside the unit suites.',
      );
    const snapshot = file === 'spec/hub-api/snapshot.json' || /^plugins\/[^/]+\/hub-api\.json$/.test(file);
    if (
      snapshot ||
      [
        'backend/kernel/ownership.ts',
        'backend/scripts/ownership.ts',
        'desktop/src/remoteRouter.ts',
        'packages/hub-contract/src/path.ts',
      ].includes(file)
    ) {
      add(
        file,
        'make tokens && pnpm -C desktop build',
        'Rebuild the paired desktop to verify the shared path classifier and isolated workbench grants.',
      );
    }
    if (snapshot || ['spec/generated/registry.json', 'spec/generated/session.json', 'backend/kernel/ownership.ts'].includes(file)) {
      add(
        file,
        'make tokens',
        'Edit the owning feature settings, route metadata or backend/shared/agents/kinds.ts. Verify generated ownership and API snapshots with make check.',
      );
    }
    if (file.endsWith('.css') && (file.startsWith('renderer/') || file.startsWith('packages/') || /^plugins\/[^/]+\/ui\//.test(file))) {
      add(file, 'pnpm -C renderer test theme cssOwnership', 'Verify token and stylesheet ownership in both themes.');
    }
    if (
      file === 'backend/shared/agents/kinds.ts' ||
      file.startsWith('plugins/agents/machine/detect/') ||
      file.startsWith('backend/shared/agents/transcript/') ||
      file.startsWith('backend/machine/agents/') ||
      file.startsWith('plugins/chat/machine/pi/')
    )
      add(
        file,
        'make tokens && (cd backend && bun test shared/agents && bun run test --plugin agents && bun run test --plugin chat)',
        'Generate from backend/shared/agents/kinds.ts. Check detection, transcripts, Full access denial and strict isolation. Confirm minimum versions with real programs. Unknown protocols must never fall through to ACP.',
      );
    if (
      /^plugins\/[^/]+\/manifest\.json$/.test(file) ||
      file.startsWith('spec/languages.') ||
      file.startsWith('backend/kernel/config/keybindings/') ||
      file === 'backend/scripts/contributions.ts' ||
      file === 'backend/scripts/create-builtin.ts'
    )
      add(
        file,
        'make tokens && (cd backend && bun test scripts/contributions.test.ts scripts/ownership.test.ts kernel/config/keybindings) && pnpm -C renderer test plugins keys i18n && pnpm -C renderer test:packages highlight fileLanguage keys',
        'Verify host assembly, keyboard defaults, command owners, shared languages and lazy panel discovery.',
      );
    if (
      file === 'backend/scripts/contributions.ts' ||
      file === 'backend/scripts/create-builtin.ts' ||
      file === 'scripts/dev-plugins.ts' ||
      file === 'scripts/lib/workspace.mts' ||
      file === 'scripts/client-boundaries.mts' ||
      /^plugins\/[^/]+\/manifest\.json$/.test(file) ||
      pluginLifecycle(file)
    ) {
      add(
        file,
        'bun scripts/dev.ts plugin verify --run',
        'Compare both template orders, generated inputs, lazy chunks and staged renderer bytes in temporary copies.',
      );
    }
    if (
      file === 'scripts/dev-packages.ts' ||
      file === 'backend/scripts/build.ts' ||
      file === 'backend/scripts/payload-archive.ts' ||
      file === 'backend/scripts/contributions.ts' ||
      /^plugins\/(latex|statistics)\/manifest\.json$/.test(file)
    ) {
      add(
        file,
        'bun scripts/dev.ts plugin verify --packages --run',
        'Build the LaTeX and Statistics packages alone and compare both Git merge orders in a temporary checkout.',
      );
    }
    if (
      file === 'backend/shared/lib/credentialed-http.ts' ||
      file === 'backend/shared/lib/http.ts' ||
      file === 'backend/shared/lib/metadataTransport.ts'
    )
      addScenario(file, usage);
    if (pluginLifecycle(file) || file === 'e2e/tests/plugin-hmr.spec.ts')
      add(
        file,
        "make e2e E2E_ARGS='tests/plugin-hmr.spec.ts'",
        'Exercise the development proxy, preserve a dirty document and reject retired commands in Electron.',
      );
    if (
      file === 'scripts/layout-client.ts' ||
      file === 'desktop/src/pluginHost.ts' ||
      file === 'backend/kernel/access/routes.ts' ||
      file === 'backend/kernel/hublink/server/types.ts' ||
      file.startsWith('packages/desktop-contract/src/contract/inspection') ||
      file === 'renderer/src/state/terms.ts' ||
      file === 'desktop/src/main/ipc.ts' ||
      file === 'desktop/src/preload.ts' ||
      file === 'desktop/src/main.ts' ||
      file === 'desktop/src/pluginEndpoints.ts'
    ) {
      for (const scenario of desktopPluginScenarios(root)) addScenario(file, scenario);
    }
    const sample = playgroundSample(file);
    const command =
      /^packages\/session-views\/src\/conversation\/(ToolCall\.tsx|conversation\.css)$/.test(file) ||
      /^packages\/ui\/src\/(ui\/(Tooltip|ContentHints)\.tsx|lib\/nativeHints\.ts)$/.test(file);
    if (
      sample ||
      file === 'packages/ui/vite.mjs' ||
      file === 'renderer/playground.html' ||
      file.startsWith('e2e/harness/playground') ||
      file === 'e2e/inspect.ts' ||
      file === 'e2e/tests/playground-inspection.spec.ts' ||
      file === 'packages/desktop-contract/src/contract/inspectionRpc.ts' ||
      file.startsWith('renderer/src/pages/playground')
    )
      add(
        file,
        "make e2e E2E_ARGS='tests/playground-inspection.spec.ts'",
        'Check isolated input and screenshot consent, stale targets and cancellation.',
      );
    const matrix =
      playgroundSource(file) ||
      file === 'packages/ui/vite.mjs' ||
      file === 'spec/tokens.json' ||
      file === 'packages/ui/src/tokens.css' ||
      file === 'packages/ui/src/styles/vars.css';
    if (matrix)
      add(
        file,
        'bun scripts/dev.ts playground --check --extended --evidence',
        'Verify the split sample, copied conditions and the calibrated geometry checks.',
      );
    if (command || file === 'packages/ui/src/styles/overlays.css') {
      add(file, 'bun scripts/dev.ts playground --check --case zoom150 --scene command', 'Check a long tool command at 150% zoom.');
      add(file, 'bun scripts/dev.ts playground --check --case zoom125 --scene wide', 'Check wide Chinese paths at 125% zoom.');
    }
    if (sample || command || file === 'e2e/fakes/acp.ts' || file === 'renderer/src/core/zoom.ts')
      add(
        file,
        `make e2e E2E_ARGS="plugins/chat/tests/chat.spec.ts -g 'Playground command'"`,
        'Check the same synthetic tool row in Electron while changing the window zoom.',
      );
    if (rendererBuild(file))
      add(file, 'pnpm -C renderer run build', 'Verify build contributions, bundled notices and offline assets in the renderer output.');
    if (
      file === 'renderer/src/app/plugins.ts' ||
      file.startsWith('renderer/src/plugin-host/') ||
      /^plugins\/[^/]+\/(ui\/|manifest\.json$)/.test(file)
    )
      add(
        file,
        'pnpm -C renderer test pluginManifests pluginPlatform',
        'Verify lightweight manifests, translations, activation, disposal and late results.',
      );
    if (
      !matrix &&
      (command ||
        file.startsWith('packages/ui/src/styles/') ||
        file.startsWith('packages/ui/src/ui/') ||
        file.startsWith('packages/session-views/src/conversation/') ||
        file === 'renderer/src/app/plugins.ts' ||
        file.startsWith('renderer/src/plugin-host/') ||
        /^plugins\/[^/]+\/ui\//.test(file) ||
        (file.startsWith('renderer/') && file.endsWith('.css')))
    )
      add(file, 'bun scripts/dev.ts playground --check', 'Check synthetic panels and tool hints in Chromium.');
    for (const dataset of datasets) {
      if (datasetInputs(dataset).has(file)) add(file, 'bun scripts/dev.ts dataset ' + dataset.id, dataset.comparison);
    }
    if (file.startsWith('backend/kernel/machines/transport/') || file === 'backend/scripts/build.ts')
      add(file, 'make it', 'Check the packaged host over SSH, including takeover and launch environment isolation.');
    if (file.startsWith('backend/shared/artifacts/') || file.startsWith('plugins/ai/shared/models/') || file.startsWith('plugins/deps/'))
      add(
        file,
        'bun scripts/dev.ts dataset model-catalog',
        'Check the model catalog consumed by the manager against the effective pin and its fallback.',
      );
    if (file.startsWith('plugins/pricing/'))
      add(file, "make test TEST_ARGS='--plugin pricing'", 'Offline pricing, historical estimates and scan cache coverage.');
    if (sharedScenario.test(file) && existsSync(join(root, file)) && !checks.some((c) => c.path === file)) addScenario(file, file);
  }
  for (const plugin of plugins) {
    for (const path of plugin.inputs) {
      if (pluginScenario(path)) {
        if (plugin.scenarios.includes(path)) addScenario(path, path);
        continue;
      }
      if (path === 'plugins/gui/hub/__tests__/latency.test.ts')
        add(path, 'make test-gui-latency', 'Run the optional display latency scenarios in Docker.');
      else if (plugin.integration && !databaseInput(plugin.integration) && !pluginClientSource(path))
        add(
          path,
          'make it',
          'Real integration coverage in ' + plugin.integration + ' requires the terminal core and integration environment.',
        );
      for (const scenario of plugin.scenarios) addScenario(path, scenario);
    }
  }
  return checks;
}

export function printGuidance(plan: { plugins: ReturnType<typeof pluginImpact>; checks: ReturnType<typeof guidance> }) {
  for (const plugin of plan.plugins) {
    console.log('Plugin', plugin.id, plugin.manifest ?? 'manifest missing', plugin.inputs.length, 'changed files');
    if (!plugin.scenarios.length) console.log('  No local or declared cross-plugin scenario. Review cross-feature coverage manually.');
  }
  const groups = new Map<string, string[]>();
  for (const row of plan.checks) {
    const paths = groups.get(row.command) ?? [];
    paths.push(row.path);
    groups.set(row.command, paths);
  }
  for (const [command, paths] of groups) {
    console.log('  [not-run]', command);
    console.log(
      '    ',
      paths[0],
      paths.length > 1 ? '(+' + (paths.length - 1) + ' more)' : '',
      plan.checks.find((c) => c.command === command)!.reason,
    );
  }
}
