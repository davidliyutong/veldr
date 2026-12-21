import type { BuildContribution } from '../build';
import { EXCALIDRAW_ASSET_PATH } from '../src/lib/vendor/excalidraw/assets.ts';
import {
  withCanvasGestures,
  localeOf,
  namesCdnFallback,
  withLocaleStrings,
  withLocalFontFallback,
  type LocaleStrings,
} from '../src/lib/vendor/excalidraw/excalidrawPatch.ts';
import { EXCALIDRAW_ZH_CN } from '../src/lib/vendor/excalidraw/i18n/excalidraw.zh-CN.ts';

// Excalidraw's published code, patched (./excalidrawPatch.ts):
// its fonts name a CDN copy after the local one, which the page's CSP
// refuses and reports for every font face, so the fallback becomes the local
// path; its zh-CN locale lacks strings, which it showed in English, so the
// app's translations fill them in. Applied to the build and, in development,
// to the dependency optimizer, which bundles Excalidraw before any plugin of
// the app sees it. A version that sets either otherwise fails the build
// here, not in the browser.
const EXCALIDRAW_STRINGS: Record<string, LocaleStrings> = { 'zh-CN': EXCALIDRAW_ZH_CN };

export default {
  dependency: '@excalidraw/excalidraw',
  assets: [{ from: 'dist/prod/fonts', to: EXCALIDRAW_ASSET_PATH.slice(1) + 'fonts/' }],
  notices: () =>
    `\n## Excalidraw bundled fonts (@excalidraw/excalidraw, OFL-1.1 / MIT)\n\nExcalifont, Virgil, Cascadia Code, Assistant, Comic Shanns, Liberation Sans, Lilita One, Nunito, and Xiaolai font subsets bundled from @excalidraw/excalidraw for offline whiteboard rendering.\n`,
  optimize: true,
  transform(code, id) {
    if (!/[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]/.test(id)) return null;
    const extra = EXCALIDRAW_STRINGS[localeOf(id) ?? ''];
    if (extra) {
      const patched = withLocaleStrings(code, extra);
      if (patched === undefined)
        throw Error(`${id}: Excalidraw's locale does not export its strings where excalidrawPatch.ts looks for them`);
      return patched;
    }
    if (/[\\/]index\.js$/.test(id)) {
      const gestures = withCanvasGestures(code);
      if (!gestures) throw Error(`${id}: cannot locate Excalidraw's canvas gesture listeners`);
      if (!namesCdnFallback(code)) return gestures;
      code = gestures;
    }
    if (!namesCdnFallback(code)) return null;
    const patched = withLocalFontFallback(code, EXCALIDRAW_ASSET_PATH);
    if (patched === undefined)
      throw Error(`${id}: Excalidraw's font fallback (ASSETS_FALLBACK_URL) is not where excalidrawPatch.ts looks for it`);
    return patched;
  },
} satisfies BuildContribution;
