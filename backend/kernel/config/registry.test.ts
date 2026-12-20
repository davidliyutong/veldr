// The registry's contents for a hub of features (registry.ts); the
// composed hub's, against the files in the repository, are tested with
// its composition (hosts/bun/registry.test.ts).
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRegistry, hubModules, fillReference, registryInput, translationKeys, updateRegistry } from './registry.ts';
import { DOWNLOAD, TRANSPORT } from '../machines/settings.ts';
import { REMOTE } from './remote.ts';
import { bool, defineModule, enumOf, Settings } from './settings/index.ts';
import { UI } from './ui/index.ts';

/** A feature with a section of its own, a setting with a flag and an enum. */
const extra = {
  id: 'extra',
  settings: defineModule({
    sections: [{ id: 'extra', order: 80, plugin: 'extra' }],
    settings: {
      'extra.on': bool({ owner: 'backend', default: true, section: 'extra', order: 10, flag: 'extra-on', usage: 'turns it on' }),
      'extra.mode': enumOf(['a', 'b'], { owner: 'ui', default: 'a', section: 'extra', order: 20 }),
      // A member of a family, in a vocabulary, following the family's default.
      'extra.mode.claude': enumOf(['inherit', 'a', 'b'], {
        owner: 'ui',
        default: 'inherit',
        section: 'extra',
        order: 30,
        vocab: 'extra.mode',
        inheritsFrom: 'extra.mode',
        optionRequires: { b: [{ key: 'extra.on', values: [true] }] },
        entity: { kind: 'agent', id: 'claude' },
      }),
    },
  }),
};
const input = registryInput([{ id: 'machines', toggle: false }, extra]);

describe('hub modules', () => {
  // The user interface's module, the switches of the features that have
  // one in the features' order, then the features' own modules in that
  // order; a feature that is always on has no switch.
  test("the features' modules and switches, in their order", () => {
    const files = defineModule({
      sections: [{ id: 'files', order: 66, plugin: 'files' }],
      settings: { 'files.showHidden': bool({ owner: 'ui', default: true, section: 'files', order: 10 }) },
    });
    const modules = hubModules([
      { id: 'machines', toggle: false },
      { id: 'vscode', defaultOff: true },
      { id: 'files', settings: files },
      extra,
    ]);
    expect(modules[0]).toBe(UI);
    expect(modules.at(-1)).toBe(REMOTE);
    expect(modules.indexOf(files)).toBeLessThan(modules.indexOf(extra.settings));
    const s = new Settings('', { catalog: modules, flags: { 'machine-download': 'false' } });
    expect(s.lookup('plugins.machines.enabled')).toBeUndefined();
    expect(s.lookup('plugins.vscode.enabled')).toMatchObject({ default: false, order: 10 });
    expect(s.lookup('plugins.vscode.browser')).toBeUndefined();
    expect(s.lookup('plugins.files.enabled')).toMatchObject({ default: true, order: 20 });
    expect(s.lookup('plugins.extra.enabled')).toMatchObject({ default: true, order: 30 });
    expect(s.lookup('files.showHidden')?.default).toBe(true);
    expect(s.lookup('extra.on')?.default).toBe(true);

    const publish = s.prepareCatalog(hubModules([]))();
    publish();
    expect(s.lookup('files.showHidden')).toBeUndefined();
    expect(s.lookup('plugins.extra.enabled')).toBeUndefined();
    expect(s.bool(DOWNLOAD, 'box')).toBe(false);
    expect(s.string(TRANSPORT, 'box')).toBe('yamux');
  });
});

describe('registry', () => {
  test('translation keys', () => {
    const keys = translationKeys(input);
    for (const k of [
      'settings.terminal.fontSize',
      'settings.terminal.cursorStyle.bar',
      'settings.section.colors',
      'settings.section.extra',
      'settings.extra.mode.b',
      'settings.plugins.extra.enabled',
      'command.tab.new',
      'command.section.pane',
    ]) {
      expect(keys).toContain(k);
    }
    expect(keys).toEqual([...keys].sort());
    // A member of a family is named by the family's words with its name; a
    // vocabulary's options by its words; the option following another
    // setting by that setting's value.
    expect(keys).toContain('settings.extra.mode.$agent');
    expect(keys).toContain('vocab.extra.mode.a');
    expect(keys).not.toContain('settings.extra.mode.claude');
    expect(keys.filter((k) => k.includes('inherit'))).toEqual([]);
  });

  // What the UIs need beyond a default, for a hub of an earlier release.
  test('setting hints', () => {
    const doc = JSON.parse(buildRegistry(input)) as { settingHints: Record<string, unknown> };
    expect(doc.settingHints['extra.mode.claude']).toEqual({
      entity: { kind: 'agent', id: 'claude' },
      vocab: 'extra.mode',
      inheritsFrom: 'extra.mode',
      optionRequires: { b: [{ key: 'extra.on', values: [true] }] },
    });
    expect(doc.settingHints['extra.mode']).toBeUndefined();
  });

  // Each section's place in the navigation, for a hub of an earlier
  // release: its domain (a feature's section without one is a plugin's)
  // and its order there.
  test('section placement', () => {
    const doc = JSON.parse(buildRegistry(input)) as { sections: Record<string, { domain: string; order: number }> };
    expect(doc.sections.extra).toEqual({ domain: 'plugins', order: 80 });
    expect(doc.sections.colors).toEqual({ domain: 'terminal', order: 40 });
    expect(doc.sections.layout).toEqual({ domain: 'general', order: 20 });
    expect(doc.sections.remote).toEqual({ domain: 'remote', order: 80 });
    expect(Object.keys(doc.sections)).toEqual(Object.keys(doc.sections).sort());
  });

  // The tables are written between their markers, list every setting and
  // command, and a document without the markers is refused.
  test('reference tables', () => {
    const doc = [
      'intro',
      '<!-- make tokens: settings -->',
      'STALE-TABLE',
      '<!-- end of make tokens: settings -->',
      'middle',
      '<!-- make tokens: commands -->',
      '<!-- end of make tokens: commands -->',
      'end',
      '',
    ].join('\n');
    const out = fillReference(doc, input);
    for (const want of [
      'intro\n<!-- make tokens: settings -->\n\n| Setting | Values | Default | Flag | Scope | Owner |',
      '| `terminal.fontSize` |',
      '| `extra.on` | `true`, `false` | `true` | `--extra-on` | – | `backend` |',
      '| `extra.mode` | `a`, `b` | `"a"` | – | – | `ui` |',
      '`--extra-on`',
      '| `tab.new` | `terminal` | `cmd+t` | `ctrl+t` | `ctrl+t` |',
      '<!-- end of make tokens: settings -->\nmiddle\n',
      '\nend\n',
    ]) {
      expect(out).toContain(want);
    }
    const reg = JSON.parse(buildRegistry(input)) as { settingOwners: Record<string, string> };
    expect(reg.settingOwners['terminal.fontSize']).toBe('ui');
    expect(reg.settingOwners['extra.on']).toBe('backend');
    expect(reg.settingOwners['extra.mode']).toBe('ui');
    expect(reg.settingOwners['plugins.extra.enabled']).toBe('backend');
    expect(out).not.toContain('STALE-TABLE');
    // In the navigation's order: the terminal's colors (Terminal) before
    // the notifications (General & Appearance) though their section's order
    // is lower, a plugin's section after both.
    const at = (key: string) => out.indexOf(`| \`${key}\` |`);
    expect(at('terminal.colorScheme.dark')).toBeGreaterThan(at('notifications.sound'));
    expect(at('extra.on')).toBeGreaterThan(at('terminal.colorScheme.dark'));
    expect(fillReference(out, input)).toBe(out);
    expect(() => fillReference('no markers', input)).toThrow();
  });

  test('update and check', () => {
    const root = mkdtempSync(join(tmpdir(), 'registry-test-'));
    const doc =
      '<!-- make tokens: settings -->\n<!-- end of make tokens: settings -->\n<!-- make tokens: commands -->\n<!-- end of make tokens: commands -->\n';
    try {
      mkdirSync(join(root, 'docs'));
      writeFileSync(join(root, 'docs/reference.md'), doc);
      const outputs = ['spec/generated/registry.json', 'spec/generated/session.json', 'docs/reference.md'];
      expect(updateRegistry(root, input, true)).toEqual(outputs);
      expect(readFileSync(join(root, 'docs/reference.md'), 'utf8')).toBe(doc);
      expect(updateRegistry(root, input)).toEqual(outputs);
      expect(updateRegistry(root, input, true)).toEqual([]);
      expect(readFileSync(join(root, 'spec/generated/registry.json'), 'utf8')).toBe(buildRegistry(input));
      expect(readFileSync(join(root, 'docs/reference.md'), 'utf8')).toBe(fillReference(doc, input));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
