// The build's patches of Excalidraw's published code
// (excalidrawPatch.ts), run on the installed version's
// development and production builds: its fonts' CDN fallback, which the
// page's CSP reported for every font face, becomes the local asset path; its
// zh-CN locale gets the strings it lacks (i18n/excalidraw.zh-CN.ts), each one
// of Excalidraw's with its placeholders, as its module's exports, keeping its
// own, so none shows in English.

import { afterEach, describe, expect, it } from 'vitest';
import { EXCALIDRAW_ASSET_PATH } from '../../lib/vendor/excalidraw/assets';
import {
  withCanvasGestures,
  localeOf,
  namesCdnFallback,
  withLocaleStrings,
  withLocalFontFallback,
  type LocaleStrings,
} from '../../lib/vendor/excalidraw/excalidrawPatch';
import { EXCALIDRAW_ZH_CN } from '../../lib/vendor/excalidraw/i18n/excalidraw.zh-CN';

// Node's modules by names TypeScript does not resolve here (the web project
// has no Node types), as the other tests that read files do.
const node = <T>(name: string) => import(/* @vite-ignore */ name) as Promise<T>;
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = await node<{
  mkdtempSync(prefix: string): string;
  readdirSync(dir: URL): string[];
  readFileSync(file: URL, enc: 'utf8'): string;
  rmSync(path: string, o: { recursive: boolean; force: boolean }): void;
  writeFileSync(file: URL, data: string): void;
}>('node:fs');
const { tmpdir } = await node<{ tmpdir(): string }>('node:os');
const { pathToFileURL } = await node<{ pathToFileURL(path: string): URL }>('node:url');

const DIST = new URL('../../../../renderer/node_modules/@excalidraw/excalidraw/dist/', import.meta.url);
const BUILDS = ['dev', 'prod'] as const;

type Strings = Record<string, string>;
const flat = (o: LocaleStrings, prefix = '', out: Strings = {}): Strings => {
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string') out[prefix + k] = v;
    else flat(v, `${prefix}${k}.`, out);
  }
  return out;
};
/** A string as Excalidraw's t() reads a locale: through its module's exports. */
const read = (ns: Record<string, unknown>, path: string) =>
  path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], ns);
const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
const load = async (file: URL) => (await import(/* @vite-ignore */ file.href)) as Record<string, unknown>;

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

it.each(BUILDS)('attaches and removes drag listeners on the canvas window (%s)', (build) => {
  const code = readFileSync(new URL(`${build}/index.js`, DIST), 'utf8');
  const patched = withCanvasGestures(code);
  expect(patched).toContain('this.interactiveCanvas.ownerDocument.defaultView.addEventListener("pointermove"');
  expect(patched).toMatch(/this\.interactiveCanvas\.ownerDocument\.defaultView\.removeEventListener\(\s*"pointerup"/);
});

describe("Excalidraw's fonts", () => {
  it('fall back to the local asset path, never to esm.sh', () => {
    for (const build of BUILDS) {
      const dir = new URL(`${build}/`, DIST);
      const chunks = readdirSync(dir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(new URL(f, dir), 'utf8'))
        .filter(namesCdnFallback);
      expect(chunks, build).toHaveLength(1);
      const patched = withLocalFontFallback(chunks[0], EXCALIDRAW_ASSET_PATH);
      expect(patched, build).toBeDefined();
      expect(patched).not.toContain('esm.sh');
      const expr = 'new URL("/assets/excalidraw/", location.href).href';
      expect(patched).toContain(expr);
      // An absolute URL on the page's own origin, as Excalidraw resolves fonts against it.
      expect(new Function('location', `return ${expr}`)({ href: 'https://app.localhost/m/a/gui/1' })).toBe(
        'https://app.localhost/assets/excalidraw/',
      );
    }
    expect(withLocalFontFallback('export const x = 1;', EXCALIDRAW_ASSET_PATH)).toBeUndefined();
    expect(withLocalFontFallback('P(a,"ASSETS_FALLBACK_URL","https://cdn.example/");', EXCALIDRAW_ASSET_PATH)).toBeUndefined();
  });
});

describe("Excalidraw's zh-CN locale", () => {
  it('gets the strings it lacks as its exports, keeping its own, so none is left in English', async () => {
    const extra = flat(EXCALIDRAW_ZH_CN);
    tmp = mkdtempSync(`${tmpdir()}/excalidraw-locale-`);
    for (const build of BUILDS) {
      const dir = new URL(`${build}/locales/`, DIST);
      const file = (lang: string) =>
        new URL(
          readdirSync(dir).find((f) => localeOf(new URL(f, dir).pathname) === lang)!,
          dir,
        );
      const en = flat((await load(file('en'))).default as LocaleStrings);
      const original = flat((await load(file('zh-CN'))).default as LocaleStrings);
      // Each is one of Excalidraw's strings, with its placeholders.
      for (const [k, v] of Object.entries(extra)) {
        expect(en[k], `${k} is not one of Excalidraw's strings`).toBeDefined();
        expect(placeholders(v), k).toEqual(placeholders(en[k]));
      }
      const patched = withLocaleStrings(readFileSync(file('zh-CN'), 'utf8'), EXCALIDRAW_ZH_CN);
      expect(patched, build).toBeDefined();
      // Loaded from elsewhere: its shared chunks from where they are, without its source map.
      const at = pathToFileURL(`${tmp}/zh-CN-${build}.js`);
      const code = patched!.replace(/(["'])\.\.\/(chunk-)/g, `$1${new URL('../', dir).href}$2`);
      writeFileSync(at, code.replace(/^\/\/# sourceMappingURL=.*$/m, ''));
      const ns = await load(at);
      expect(
        Object.keys(en).filter((k) => !read(ns, k)),
        `${build}: strings left in English`,
      ).toEqual([]);
      for (const [k, v] of Object.entries(original)) if (v) expect(read(ns, k), k).toBe(v);
      expect(read(ns, 'labels.arrowtypes')).toBe('箭头类型');
      expect(read(ns, 'search.title')).toBe('在画布上查找');
    }
  });

  it('is found by its module, and a module that does not export its strings as 0.18 does is refused', () => {
    const at = (path: string) => new URL(path, DIST).pathname;
    expect(localeOf(at('prod/locales/zh-CN-LNUGB5OW.js'))).toBe('zh-CN');
    expect(localeOf(at('prod/locales/percentages-BXMCSKIN.js'))).toBeUndefined();
    expect(localeOf(at('prod/chunk-K2UTITRG.js'))).toBeUndefined();
    expect(withLocaleStrings('export const x = 1;', EXCALIDRAW_ZH_CN)).toBeUndefined();
    expect(withLocaleStrings('var a = {}; export { a as labels };', EXCALIDRAW_ZH_CN)).toBeUndefined();
  });
});
