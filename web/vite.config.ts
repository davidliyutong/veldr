import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { APP_NAME } from './src/brand';
import { scopePdfViewerCss } from './src/pdf/scope';
import { EXCALIDRAW_ASSET_PATH } from './src/plugins/whiteboard/excalidrawAssets';
import {
  localeOf,
  namesCdnFallback,
  withLocaleStrings,
  withLocalFontFallback,
  type LocaleStrings,
} from './src/plugins/whiteboard/excalidrawPatch';
import { EXCALIDRAW_ZH_CN } from './src/plugins/whiteboard/i18n/excalidraw.zh-CN';

const hub = process.env.VELDR_HUB ?? 'http://127.0.0.1:7780';
const desktopHmrPort = (() => {
  const raw = process.env.VITE_DESKTOP_HMR_PORT;
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : 0;
})();

// index.html title and the PWA manifest come from src/brand.ts.
function brand(): Plugin {
  const manifest = JSON.stringify(
    {
      name: APP_NAME,
      short_name: APP_NAME,
      start_url: '/',
      display: 'standalone',
      display_override: ['window-controls-overlay', 'standalone'],
      background_color: '#0a0a0a',
      theme_color: '#0a0a0a',
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
    },
    null,
    2,
  );
  return {
    name: 'brand',
    transformIndexHtml: (html) => html.replaceAll('%APP_NAME%', APP_NAME),
    configureServer(server) {
      server.middlewares.use('/manifest.webmanifest', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json');
        res.end(manifest);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifest });
    },
  };
}

// The bundled terminal font, terminal emulator, VSCodium logo and the AI
// services' marks are not npm packages the UI imports, so Vite's license
// list leaves them out (src/terminal/fonts/README.md,
// scripts/fetch-ghostty-vt.sh, src/assets/vscodium/README.md,
// src/assets/ai-logos/README.md). Monaco bundles code of other projects,
// whose notices it ships beside its license. The grammars code is colored
// with (@shikijs/langs) are those of the collection tm-grammars, built from
// many projects' grammars: its notices name each one's license. They are
// read from that package, a development dependency of the version
// @shikijs/langs was built from, which nothing else uses.
const grammarsVersion = (): string =>
  (JSON.parse(readFileSync(new URL('./node_modules/tm-grammars/package.json', import.meta.url), 'utf8')) as { version: string }).version;

function bundledLicenses(): Plugin {
  return {
    name: 'bundled-licenses',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const out = bundle['licenses.md'];
        if (out?.type !== 'asset') return;
        const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').trim();
        out.source =
          `${String(out.source).trimEnd()}\n\n## JetBrains Mono - 2.304 (OFL-1.1)\n\n${read('./src/terminal/fonts/OFL.txt')}\n` +
          `\n## libghostty-vt (Ghostty cf5519b22f91, MIT)\n\n${read('./src/vt/LICENSE')}\n` +
          `\n## VSCodium logo (VSCodium ca7f7b44b5e5, MIT)\n\n${read('./src/assets/vscodium/LICENSE')}\n` +
          `\n## AI service marks (Lobe Icons, @lobehub/icons-static-svg 1.102.0, MIT)\n\n${read('./src/assets/ai-logos/LICENSE')}\n` +
          `\n## Third-party notices of monaco-editor\n\n${read('./node_modules/monaco-editor/ThirdPartyNotices.txt')}\n` +
          `\n## Third-party notices of the code grammars (tm-grammars ${grammarsVersion()}, through Shiki)\n\n${read('./node_modules/tm-grammars/NOTICE')}\n` +
          `\n## Excalidraw bundled fonts (@excalidraw/excalidraw, OFL-1.1 / MIT)\n\nExcalifont, Virgil, Cascadia Code, Assistant, Comic Shanns, Liberation Sans, Lilita One, Nunito, and Xiaolai font subsets bundled from @excalidraw/excalidraw for offline whiteboard rendering.\n` +
          pdfjsLicenses(read);
      },
    },
  };
}

// pdf.js (src/pdf/pdfjs.ts) fetches data while it reads a PDF: CMaps for
// CJK fonts, the 14 standard fonts, WebAssembly image decoders and an ICC
// profile. They are served from the UI's own origin under
// assets/pdfjs/ (PDFJS_ASSETS), copied from pdfjs-dist into the build and
// served by Vite in development; the scripting sandbox's QuickJS is left
// out (the UI runs no PDF scripts). Their licenses go to licenses.md.
const PDFJS_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const;
const pdfjsRoot = () => resolve(fileURLToPath(new URL('./node_modules/pdfjs-dist', import.meta.url)));
const pdfjsShipped = (name: string) => !/^LICENSE/.test(name) && !/^quickjs/.test(name);

function pdfjsLicenses(read: (path: string) => string): string {
  const version = (JSON.parse(read('./node_modules/pdfjs-dist/package.json')) as { version: string }).version;
  let out = `\n## Data files of pdf.js (pdfjs-dist ${version}): CMaps, standard fonts, WebAssembly decoders, ICC profile\n`;
  for (const dir of PDFJS_DIRS) {
    for (const name of readdirSync(join(pdfjsRoot(), dir)).sort()) {
      if (!/^LICENSE/.test(name) || /QUICKJS/.test(name)) continue;
      out += `\n### ${dir}/${name}\n\n${read(`./node_modules/pdfjs-dist/${dir}/${name}`)}\n`;
    }
  }
  return out;
}

function pdfjsAssets(): Plugin {
  const urlPrefix = '/assets/pdfjs/';
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split('?')[0] ?? '';
        if (!rawUrl.startsWith(urlPrefix)) return next();
        const [dir, name, ...rest] = rawUrl.slice(urlPrefix.length).split('/');
        if (rest.length || !name || !(PDFJS_DIRS as readonly string[]).includes(dir) || !pdfjsShipped(name) || !/^[\w.-]+$/.test(name))
          return next();
        try {
          const data = readFileSync(join(pdfjsRoot(), dir, name));
          res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
          res.end(data);
        } catch {
          next();
        }
      });
    },
    generateBundle() {
      for (const dir of PDFJS_DIRS) {
        for (const name of readdirSync(join(pdfjsRoot(), dir)).sort()) {
          if (!pdfjsShipped(name)) continue;
          this.emitFile({ type: 'asset', fileName: `assets/pdfjs/${dir}/${name}`, source: readFileSync(join(pdfjsRoot(), dir, name)) });
        }
      }
    },
  };
}

// Excalidraw loads its hand-drawn and UI fonts at runtime from
// window.EXCALIDRAW_ASSET_PATH (defaulting to an external CDN if unset).
// Bundle all fonts from @excalidraw/excalidraw/dist/prod/fonts into
// assets/excalidraw/fonts/ and serve them in Vite dev so offline web and
// desktop builds make zero external CDN fetches.
function excalidrawAssets(): Plugin {
  const fontsRoot = resolve(fileURLToPath(new URL('./node_modules/@excalidraw/excalidraw/dist/prod/fonts', import.meta.url)));
  const urlPrefix = '/assets/excalidraw/fonts/';
  const mimeTypes: Record<string, string> = {
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.css': 'text/css; charset=utf-8',
  };

  function walk(dir: string, out: string[] = []): string[] {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.isFile()) out.push(full);
    }
    return out;
  }

  return {
    name: 'excalidraw-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split('?')[0] ?? '';
        if (!rawUrl.startsWith(urlPrefix)) return next();
        let rel: string;
        try {
          rel = decodeURIComponent(rawUrl.slice(urlPrefix.length));
        } catch {
          res.statusCode = 400;
          res.end();
          return;
        }
        const target = resolve(fontsRoot, rel);
        if (target !== fontsRoot && !target.startsWith(fontsRoot + sep)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        try {
          if (!statSync(target).isFile()) return next();
          const data = readFileSync(target);
          res.setHeader('Content-Type', mimeTypes[extname(target).toLowerCase()] ?? 'application/octet-stream');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.end(data);
        } catch {
          next();
        }
      });
    },
    generateBundle() {
      const files = walk(fontsRoot).sort();
      for (const abs of files) {
        const rel = relative(fontsRoot, abs).split(sep).join('/');
        this.emitFile({
          type: 'asset',
          fileName: `assets/excalidraw/fonts/${rel}`,
          source: readFileSync(abs),
        });
      }
    },
  };
}

// Excalidraw's published code, patched (src/plugins/whiteboard/excalidrawPatch.ts):
// its fonts name a CDN copy after the local one, which the page's CSP
// refuses and reports for every font face, so the fallback becomes the local
// path; its zh-CN locale lacks strings, which it showed in English, so the
// app's translations fill them in. Applied to the build and, in development,
// to the dependency optimizer, which bundles Excalidraw before any plugin of
// the app sees it. A version that sets either otherwise fails the build
// here, not in the browser.
const EXCALIDRAW_STRINGS: Record<string, LocaleStrings> = { 'zh-CN': EXCALIDRAW_ZH_CN };

function excalidrawPatches(): Plugin {
  return {
    name: 'excalidraw-patches',
    transform(code, id) {
      if (!/[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]/.test(id)) return null;
      const extra = EXCALIDRAW_STRINGS[localeOf(id) ?? ''];
      if (extra) {
        const patched = withLocaleStrings(code, extra);
        if (patched === undefined)
          this.error(`${id}: Excalidraw's locale does not export its strings where excalidrawPatch.ts looks for them`);
        return { code: patched, map: null };
      }
      if (!namesCdnFallback(code)) return null;
      const patched = withLocalFontFallback(code, EXCALIDRAW_ASSET_PATH);
      if (patched === undefined)
        this.error(`${id}: Excalidraw's font fallback (ASSETS_FALLBACK_URL) is not where excalidrawPatch.ts looks for it`);
      return { code: patched, map: null };
    },
  };
}

// KaTeX's stylesheet offers each font as woff2, woff and ttf. Every browser
// the UI runs in reads woff2, so the others stay out of the bundle (and the
// binary that embeds it). Runs before Vite resolves the stylesheet's URLs.
function katexWoff2(): Plugin {
  return {
    name: 'katex-woff2',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css$/.test(id)) return;
      return code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, '');
    },
  };
}

// pdf.js's stylesheet, scoped to the PDF view (src/pdf/scope.ts): as it is
// written it also styles the app's own classes (the left sidebar took the
// look of pdf.js's sidebar) and the page's root. A version the scoping
// cannot take fails the build here, not in the window.
function pdfjsScopedCss(): Plugin {
  return {
    name: 'pdfjs-scoped-css',
    enforce: 'pre',
    transform(code, id) {
      const [path, query = ''] = id.split('?');
      // The stylesheet itself, not a module of its text or URL.
      if (!/[\\/]pdfjs-dist[\\/]web[\\/]pdf_viewer\.css$/.test(path) || /(^|&)(raw|url)\b/.test(query)) return null;
      const scoped = scopePdfViewerCss(code);
      if (scoped === undefined) this.error(`${id}: pdf.js's stylesheet has a rule src/pdf/scope.ts cannot scope to the PDF view`);
      return { code: scoped, map: null };
    },
  };
}

// Chunks made only of packages' code are shipped without source maps:
// Monaco (src/plugins/monaco.ts), the code grammars and their highlighter
// (src/highlight; a grammar is data), KaTeX. Their maps would be most of
// the embedded UI's size, for code that is not ours. A chunk with a module
// of the app keeps its map.
function monacoWithoutMaps(): Plugin {
  const ours = (id: string) => !/[\\/]node_modules[\\/]/.test(id) && !id.startsWith('\0');
  return {
    name: 'monaco-without-maps',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        for (const out of Object.values(bundle)) {
          if (out.type !== 'chunk' || !Object.keys(out.modules).length || Object.keys(out.modules).some(ours)) continue;
          delete bundle[`${out.fileName}.map`];
          out.map = null;
          out.code = out.code.replace(/\n?\/\/# sourceMappingURL=\S+\s*$/, '\n');
        }
      },
    },
  };
}

// Preloads the terminal emulator WebAssembly binary in index.html so the
// browser fetches it in parallel with the entry script rather than waiting
// until TerminalView mounts and evaluates the wasm URL.
function preloadWasm(): Plugin {
  return {
    name: 'preload-wasm',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!ctx.bundle) return html;
        const wasm = Object.keys(ctx.bundle).find((name) => /(?:^|\/)ghostty-vt-[^/]+\.wasm$/.test(name));
        if (!wasm) return html;
        return {
          html,
          tags: [
            {
              tag: 'link',
              attrs: { rel: 'preload', href: `/${wasm}`, as: 'fetch', crossorigin: '' },
              injectTo: 'head',
            },
          ],
        };
      },
    },
  };
}

// Browser builds load only the active locale chunk dynamically (src/i18n/browser.ts),
// while desktop/Node and Vitest keep the synchronous src/i18n/index.ts entry.
function dynamicLocale(): Plugin {
  const entry = fileURLToPath(new URL('./src/i18n/index.ts', import.meta.url));
  const browser = fileURLToPath(new URL('./src/i18n/browser.ts', import.meta.url));
  return {
    name: 'dynamic-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (process.env.VITEST) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id === entry) return browser;
      return null;
    },
  };
}

// React Compiler pilot scoped to the Search plugin (auto-memoizes components,
// handlers, and JSX without manual React.memo / useCallback). Runs in both
// browser builds and Vitest so render-count tests verify compiled output.
const compilerPreset = reactCompilerPreset();
const reactCompilerPilot = babel({
  include: /[\\/]src[\\/]plugins[\\/]search[\\/].*\.(?:ts|tsx)$/,
  presets: [
    {
      ...compilerPreset,
      rolldown: {
        ...compilerPreset.rolldown,
        applyToEnvironmentHook: (env) => env.config.consumer === 'client' || Boolean(process.env.VITEST),
      },
    },
  ],
});

export default defineConfig({
  plugins: [
    dynamicLocale(),
    react(),
    reactCompilerPilot,
    brand(),
    bundledLicenses(),
    excalidrawAssets(),
    excalidrawPatches(),
    pdfjsAssets(),
    pdfjsScopedCss(),
    katexWoff2(),
    monacoWithoutMaps(),
    preloadWasm(),
  ],
  worker: { plugins: () => [monacoWithoutMaps()] },
  optimizeDeps: { rolldownOptions: { plugins: [excalidrawPatches()] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 2000,
    // Licenses of the bundled dependencies, shipped inside the embedded UI.
    license: { fileName: 'licenses.md' },
  },
  server: desktopHmrPort
    ? {
        host: '127.0.0.1',
        port: desktopHmrPort,
        strictPort: true,
        ws: {
          protocol: 'ws',
          host: '127.0.0.1',
          clientPort: desktopHmrPort,
        },
      }
    : {
        port: 5173,
        proxy: {
          '/ws': { target: hub, ws: true },
          // The terminals' WebSocket (and the ssh login's) under /api.
          '/api': { target: hub, ws: true },
          '/m': {
            target: hub,
            ws: true,
            // Pages of GUI windows are the app itself.
            bypass: (req) => (/^\/m\/[^/]+\/gui\/\d+\/?(\?|$)/.test(req.url ?? '') ? '/index.html' : undefined),
          },
        },
      },
});
