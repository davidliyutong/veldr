import { describe, expect, it, vi } from 'vitest';
import * as syncI18n from '../i18n';
import { detectLocale, t } from '../i18n';
import * as rendererI18n from '../i18n/renderer';
import * as syncKitI18n from '@workspace/ui/kit';
import * as rendererKitI18n from '@workspace/ui/kit.renderer';
import { kitEn } from '@workspace/ui/kit.en';
import { kitZhCN } from '@workspace/ui/kit.zh-CN';
import { en } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';

const pluginEnglish = import.meta.glob<Record<string, string>>('../../../plugins/*/ui/i18n/en.ts', { eager: true, import: 'en' });
const pluginChinese = import.meta.glob<Record<string, string>>('../../../plugins/*/ui/i18n/zh-CN.ts', { eager: true, import: 'zhCN' });

describe('i18n', () => {
  it('detects the locale from preference, then browser languages', () => {
    expect(detectLocale('zh-CN', ['en-US'])).toBe('zh-CN');
    expect(detectLocale(null, ['zh-TW', 'en'])).toBe('zh-CN');
    expect(detectLocale(null, ['fr-FR', 'en-GB'])).toBe('en');
    expect(detectLocale('xx', ['de'])).toBe('en');
    expect(detectLocale('constructor', ['zh-CN'])).toBe('zh-CN');
    vi.stubGlobal('navigator', {});
    try {
      expect(syncI18n.systemLocale()).toBe('en');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  // The UI's build takes renderer.ts in place of index.ts (vite.config.ts):
  // whatever the UI imports from one, the other must export too.
  it('exports from the renderer what the synchronous entry exports', () => {
    const missing = Object.keys(syncI18n).filter((k) => !(k in rendererI18n));
    expect(missing).toEqual([]);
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
  // The generator enforces package namespaces and key parity. Check the
  // actual client dictionaries after merging core, kit and plugin messages.
  it('preserves every plugin message in both runtime dictionaries', () => {
    for (const [messages, merged] of [
      [pluginEnglish, en],
      [pluginChinese, zhCN],
    ] as const) {
      expect(Object.keys(messages).length).toBeGreaterThan(0);
      for (const [file, entries] of Object.entries(messages)) {
        expect(merged, file).toMatchObject(entries);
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
  it('names the suspended plugin and offers a way to resume it', () => {
    expect(en['plugins.suspended']).toContain('{plugin}');
    expect(zhCN['plugins.suspended']).toContain('{plugin}');
    expect(en['plugins.resume'].trim().length).toBeGreaterThan(0);
    expect(zhCN['plugins.resume'].trim().length).toBeGreaterThan(0);
  });
  it('publishes only the latest fully prepared language even when an older request fails', async () => {
    await rendererKitI18n.loadLocale('en');
    let fail!: () => void;
    const first = rendererKitI18n.loadLocale(
      'zh-CN',
      () =>
        new Promise<void>((_, reject) => {
          fail = () => reject(new Error('offline'));
        }),
    );
    expect(rendererKitI18n.locale).toBe('en');
    await rendererKitI18n.loadLocale('zh-CN');
    fail();
    await first;
    expect(rendererKitI18n.locale).toBe('zh-CN');
    const failed = await rendererKitI18n.loadLocale('en', async () => {
      throw new Error('offline');
    });
    expect(failed).toBe('zh-CN');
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
