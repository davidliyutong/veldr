// The registry of the hub serve composes (kernel/config/registry.ts):
// what the clients read before a hub and the reference's tables are its,
// byte for byte, and its settings follow the features' order.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { buildRegistry, fillReference, registryInput, translationKeys } from '#kernel/config/registry.ts';
import { Settings } from '#kernel/config/settings/index.ts';
import { describedFeatures } from '#hosts/common/compose.ts';

const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');
const features = describedFeatures();
const input = registryInput(features);

describe("the composed hub's registry", () => {
  test('spec/generated/registry.json', () => {
    expect(buildRegistry(input)).toBe(read('spec/generated/registry.json'));
  });

  test("docs/reference.md's tables", () => {
    const doc = read('docs/reference.md');
    expect(fillReference(doc, input)).toBe(doc);
  });

  test('translation keys', () => {
    const keys = translationKeys(input);
    for (const k of [
      'settings.group.usageRefresh',
      'settings.gui.gpu.vglrun',
      'settings.section.codeServer',
      'settings.plugins.vscode.enabled',
    ])
      expect(keys).toContain(k);
    expect(keys).not.toContain('settings.plugins.vscode.browser');
  });

  // The switches in the order the UIs list them: the features' order.
  test("the features' switches, in their order", () => {
    const s = new Settings('', { modules: input.modules });
    const switches = s
      .defs()
      .filter((d) => d.section === 'plugins')
      .map((d) => d.key);
    expect(switches).toEqual(features.filter((f) => f.toggle === undefined).map((f) => 'plugins.' + f.id + '.enabled'));
    const manifests = readdirSync(join(REPO_ROOT, 'plugins'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(
        (entry) =>
          JSON.parse(read('plugins/' + entry.name + '/manifest.json')) as { id: string; operation?: string; panel?: string; hub?: string },
      );
    expect(features.map((f) => f.id).sort()).toEqual(
      manifests
        .filter((m) => m.operation)
        .map((m) => m.id)
        .sort(),
    );
    for (const m of manifests) if (m.panel && m.operation && !m.hub) expect(switches).toContain('plugins.' + m.id + '.enabled');
    const established = [
      'plugins.vscode.enabled',
      ...[
        'browser',
        'files',
        'search',
        'git',
        'monitor',
        'usage',
        'vault',
        'agents',
        'chat',
        'history',
        'ai',
        'whiteboard',
        'databases',
        'collab',
      ].map((id) => `plugins.${id}.enabled`),
    ];
    expect(switches.filter((key) => established.includes(key))).toEqual(established);
  });

  // A feature's section names a feature of the hub (one with a switch),
  // so the UIs can list it under the plugins and say when it is off.
  test('plugin sections', () => {
    const s = new Settings('', { modules: input.modules });
    const switches = new Set(
      s
        .defs()
        .filter((d) => d.section === 'plugins')
        .map((d) => d.key.split('.')[1]),
    );
    const owned = s.sections().filter((sec) => sec.plugin);
    expect(owned.length).toBeGreaterThan(5);
    for (const sec of owned) expect(switches.has(sec.plugin!), sec.id).toBe(true);
    expect(owned.find((sec) => sec.id === 'usage')?.plugin).toBe('usage');
  });

  // Every section says where the navigation shows it; the pages people
  // look for together are in one domain.
  test('section domains', () => {
    const s = new Settings('', { modules: input.modules });
    const domain = Object.fromEntries(s.sections().map((sec) => [sec.id, sec.domain]));
    for (const [id, d] of Object.entries(domain)) expect(d, id).toBeDefined();
    expect(domain).toMatchObject({
      appearance: 'general',
      layout: 'general',
      terminal: 'terminal',
      colors: 'terminal',
      history: 'terminal',
      aiproviders: 'ai',
      chat: 'ai',
      usage: 'ai',
      collab: 'ai',
      remote: 'remote',
      machines: 'system',
      deps: 'system',
    });
  });

  // A set of options that grows (a language the UI is translated into, a
  // font, a provider or model, values from data) says so, so the UIs draw it
  // as a dropdown however few it has today (docs/features/52, Choosing a
  // control); none of them may be segmented.
  test('growing sets of options', () => {
    const s = new Settings('', { modules: input.modules });
    const defs = s.defs();
    const growing = new Set(defs.filter((d) => d.growing).map((d) => d.key));
    for (const key of [
      'appearance.language',
      'appearance.colorTheme',
      'appearance.uiFontFamily',
      'appearance.uiCjkFontFamily',
      'terminal.fontFamily',
      'terminal.cjkFontFamily',
      'terminal.colorScheme.dark',
      'window.material',
      'ai.translate.defaultLanguage',
      'ai.commit.language',
      'purpose.ai.commit',
      'purpose.chat.claude',
      'chat.permissionMode',
      'chat.permissionMode.claude',
      'usage.statusBarProvider',
    ])
      expect(growing.has(key), key).toBe(true);
    for (const d of defs) {
      if (!d.growing) continue;
      expect(['enum', 'string'], d.key).toContain(d.type);
      expect(d.control, d.key).not.toBe('segmented');
    }
    // A fixed set stays side by side.
    for (const key of ['appearance.theme', 'appearance.contrast', 'appearance.motion', 'appearance.density', 'terminal.cursorStyle'])
      expect(growing.has(key), key).toBe(false);
  });
});
