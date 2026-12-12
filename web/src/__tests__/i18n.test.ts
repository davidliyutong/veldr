import { describe, expect, it } from 'vitest';
import * as syncI18n from '../i18n';
import { detectLocale, t } from '../i18n';
import * as rendererI18n from '../i18n/renderer';
import * as syncKitI18n from '../i18n/kit';
import * as rendererKitI18n from '../i18n/kit.renderer';
import { kitEn } from '../i18n/kit.en';
import { kitZhCN } from '../i18n/kit.zh-CN';
import { en } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';
import { depsEn } from '../i18n/deps.en';
import { depsZhCN } from '../i18n/deps.zh-CN';

// A plugin's messages live in its own directory (plugins/<id>/i18n).
const pluginMessages = import.meta.glob<{ en: Record<string, string> }>('../plugins/*/i18n/en.ts', { eager: true });

describe('i18n', () => {
  it('detects the locale from preference, then browser languages', () => {
    expect(detectLocale('zh-CN', ['en-US'])).toBe('zh-CN');
    expect(detectLocale(null, ['zh-TW', 'en'])).toBe('zh-CN');
    expect(detectLocale(null, ['fr-FR', 'en-GB'])).toBe('en');
    expect(detectLocale('xx', ['de'])).toBe('en');
  });
  // The UI's build takes renderer.ts in place of index.ts (vite.config.ts):
  // whatever the UI imports from one, the other must export too.
  it('exports from the renderer what the synchronous entry exports', () => {
    const missing = Object.keys(syncI18n).filter((k) => !(k in rendererI18n));
    expect(missing).toEqual([]);
    expect(rendererI18n.locales).toEqual(syncI18n.locales);
  });
  it('substitutes every occurrence of a placeholder', () => {
    expect(t('app.withKey', { label: 'Zoom', key: 'cmd+z' })).not.toMatch(/\{(label|key)\}/);
  });
  it('keeps placeholders consistent across locales', () => {
    const vars = (s: string) =>
      [...s.matchAll(/\{(\w+)\}/g)]
        .map((m) => m[1])
        .sort()
        .join(',');
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(vars(zhCN[k]), k).toBe(vars(en[k]));
    }
  });
  it('keeps a plugin\u2019s messages under its own keys', () => {
    const files = Object.entries(pluginMessages);
    expect(files.length).toBeGreaterThan(0);
    const extraPrefixes: Record<string, readonly string[]> = {
      vscode: ['code', 'codeServer'],
    };
    for (const [file, mod] of files) {
      const id = /plugins\/([^/]+)\/i18n/.exec(file)![1];
      const prefixes = [id, ...(extraPrefixes[id] ?? [])].join('|');
      const own = new RegExp(
        `^((?:${prefixes})\\.|settings\\.(?:${prefixes})\\.|settings\\.purpose\\.(?:${prefixes})\\.|settings\\.section\\.(?:${prefixes})$|settings\\.group\\.(?:${prefixes})[A-Z]|command\\.(?:${prefixes})\\.|plugins\\.${id}\\.)`,
      );
      for (const k of Object.keys(mod.en)) {
        expect(k, file).toMatch(own);
        expect(en[k as keyof typeof en], k).toBe(mod.en[k]);
      }
    }
  });
  it('loads only the active locale dynamically in the browser runtime', async () => {
    rendererI18n.resetRendererI18nForTests();
    expect(rendererI18n.loadedLocales()).toEqual([]);

    await rendererI18n.loadLocale('zh-CN');
    expect(rendererI18n.loadedLocales()).toEqual(['zh-CN']);
    expect(rendererI18n.t('settings.title')).toBe(zhCN['settings.title']);
    expect(rendererI18n.hasMessage('perf.rendering')).toBe(true);

    rendererI18n.resetRendererI18nForTests();
    await rendererI18n.loadLocale('en');
    expect(rendererI18n.loadedLocales()).toEqual(['en']);
    expect(rendererI18n.t('settings.title')).toBe(en['settings.title']);
  });
  it('merges deps and suspended-plugin keys into both locales with exact parity', () => {
    for (const k of Object.keys(depsEn) as (keyof typeof depsEn)[]) {
      expect(en[k], k).toBe(depsEn[k]);
      expect(zhCN[k], k).toBe(depsZhCN[k]);
    }
    expect(en['settings.section.deps']).toBe(depsEn['settings.section.deps']);
    expect(en['plugins.suspended']).toContain('{plugin}');
    expect(zhCN['plugins.suspended']).toContain('{plugin}');
    expect(en['plugins.resume'].trim().length).toBeGreaterThan(0);
    expect(zhCN['plugins.resume'].trim().length).toBeGreaterThan(0);
  });
  it('exports from the kit renderer what the synchronous kit entry exports and loads only the active kit locale', async () => {
    const missing = Object.keys(syncKitI18n).filter((k) => !(k in rendererKitI18n));
    expect(missing).toEqual([]);
    for (const k of Object.keys(kitEn) as (keyof typeof kitEn)[]) {
      expect(en[k], k).toBe(kitEn[k]);
      expect(zhCN[k], k).toBe(kitZhCN[k]);
    }
    rendererKitI18n.resetKitRendererI18nForTests();
    expect(rendererKitI18n.loadedKitLocales()).toEqual([]);
    await rendererKitI18n.loadLocale('zh-CN');
    expect(rendererKitI18n.loadedKitLocales()).toEqual(['zh-CN']);
    expect(rendererKitI18n.t('ui.copy')).toBe(kitZhCN['ui.copy']);

    rendererKitI18n.resetKitRendererI18nForTests();
    await rendererKitI18n.loadLocale('en');
    expect(rendererKitI18n.loadedKitLocales()).toEqual(['en']);
    expect(rendererKitI18n.t('ui.copy')).toBe(kitEn['ui.copy']);
  });
});
