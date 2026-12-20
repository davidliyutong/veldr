import { rendererBoundaries } from '../scripts/client-boundaries.mts';
import { hostExports, lazySdkGroups, sdkModule } from '../scripts/lib/workspace.mts';
import { uiResolve, uiRuntime, uiTestServer } from '@workspace/ui/vite';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import babel from '@rolldown/plugin-babel';
import { APP_NAME } from '@workspace/client-core/brand';
import { katexWoff2, monacoWithoutMaps } from '@workspace/terminal/vite';
import { builds, pluginImports } from './builtins.build.ts';
// The dev server serves the desktop app's windows only (make dev-desktop,
// scripts/dev-desktop.sh): its shell answers the UI's files from it.
const desktopHmrPort = (() => {
  const raw = process.env.VITE_DESKTOP_HMR_PORT;
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : 0;
})();

// index.html's title comes from src/brand.ts.
function brand(): Plugin {
  return {
    name: 'brand',
    transformIndexHtml: (html) => html.replaceAll('%APP_NAME%', APP_NAME),
  };
}

// No hub serves the UI to browsers: the dev server runs only for the
// desktop app's windows, on the port make dev-desktop gives it.
function desktopOnly(): Plugin {
  return {
    name: 'desktop-only',
    apply: 'serve',
    configureServer() {
      if (!desktopHmrPort && !process.env.VITEST) {
        throw new Error('the web UI runs in the desktop app: run make dev-desktop (VITE_DESKTOP_HMR_PORT is unset)');
      }
    },
  };
}

// The bundled terminal font, terminal emulator and the AI
// services' marks are not npm packages the UI imports, so Vite's license
// list leaves them out (../packages/terminal/src/fonts/README.md,
// backend/scripts/fetch-deps.ts,
// ../packages/session-views/src/assets/ai-logos/README.md). Monaco bundles code of other projects,
// whose notices it ships beside its license. The grammars code is colored
// with (@shikijs/langs) are those of the collection tm-grammars, built from
// many projects' grammars: its notices name each one's license. They are
// read from that package, a development dependency of the version
// @shikijs/langs was built from, which nothing else uses.
const grammarsVersion = (): string =>
  (
    JSON.parse(readFileSync(new URL('../packages/session-views/node_modules/tm-grammars/package.json', import.meta.url), 'utf8')) as {
      version: string;
    }
  ).version;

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
          `${String(out.source).trimEnd()}\n\n## JetBrains Mono - 2.304 (OFL-1.1)\n\n${read('../packages/terminal/src/fonts/OFL.txt')}\n` +
          `\n## libghostty-vt (Ghostty cf5519b22f91, MIT)\n\n${read('../licenses/ghostty/LICENSE')}\n` +
          `\n## uucode (MIT)\n\n${read('../licenses/ghostty/uucode/LICENSE.md')}\n` +
          `\n${read('../licenses/ghostty/uucode/licenses/LICENSE_Bjoern_Hoehrmann')}\n` +
          `\n${read('../licenses/ghostty/uucode/licenses/LICENSE_unicode')}\n` +
          `\n## AI service marks (Lobe Icons, @lobehub/icons-static-svg 1.102.0, MIT)\n\n${read('../packages/session-views/src/assets/ai-logos/LICENSE')}\n` +
          `\n## Third-party notices of monaco-editor\n\n${read('./node_modules/monaco-editor/ThirdPartyNotices.txt')}\n` +
          `\n## Third-party notices of the code grammars (tm-grammars ${grammarsVersion()}, through Shiki)\n\n${read('../packages/session-views/node_modules/tm-grammars/NOTICE')}\n` +
          features
            .map(({ entry, root, files }) => entry.notices?.((path) => readFileSync(join(root, path), 'utf8').trim(), files) ?? '')
            .join('');
      },
    },
  };
}

// Keep build-only contributions out of the window entry graph. Index once
// so that the dev server can only serve files shipped by generateBundle.
const paths = new Map<string, string>();
const features = builds.map((entry) => {
  const root = entry.dependency
    ? resolve(import.meta.dirname, 'node_modules', entry.dependency)
    : resolve(import.meta.dirname, '../plugins', entry.id);
  const files: string[] = [];
  for (const group of entry.assets ?? []) {
    const base = resolve(root, group.from);
    const before = paths.size;
    for (const file of readdirSync(base, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name))
      .sort()) {
      files.push(relative(root, file).split(sep).join('/'));
      const local = relative(base, file).split(sep).join('/');
      if (group.include && !group.include(local)) continue;
      const name = group.to + local;
      if (paths.has(name)) throw Error('Duplicate plugin asset: ' + name);
      paths.set(name, file);
    }
    if (paths.size === before) throw Error('No assets for ' + entry.id + ' in ' + group.from);
  }
  return { entry, root, files };
});

function assets(): Plugin {
  const mime: Record<string, string> = {
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
  };
  return {
    name: 'plugin-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';
        if (!url.startsWith('/assets/')) return next();
        let file;
        try {
          file = paths.get(decodeURIComponent(url.slice(1)));
        } catch {
          res.statusCode = 400;
          res.end();
          return;
        }
        if (!file) return next();
        res.setHeader('Content-Type', mime[extname(file).toLowerCase()] ?? 'application/octet-stream');
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of paths) this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
    },
  };
}

// Monaco 0.58.0 keeps its window registry and CSSOM clones private. Expose
// them in the same modules so the optimizer cannot create a second registry.
function monacoWindows(): Plugin {
  return {
    name: 'monaco-windows',
    enforce: 'pre',
    transform(code, id) {
      const file = id.replaceAll('\\', '/').split('?')[0];
      if (!file.includes('/monaco-editor/esm/vs/')) return;
      const requireSymbol = (symbol: string) => {
        if (!code.includes(symbol)) throw new Error(`Monaco window integration: missing ${symbol} in ${file}`);
      };
      if (file.endsWith('/editor/browser/services/abstractCodeEditorService.js')) {
        // Monaco's global type, paste and undo commands pick the first
        // focused editor. Each open document can have a focused editor.
        const loop = 'for (const editor of editors) {';
        const at = code.indexOf('getFocusedCodeEditor() {');
        requireSymbol('getFocusedCodeEditor() {');
        requireSymbol(loop + '\n            if (editor.hasTextFocus())');
        return {
          code:
            `import { getActiveDocument } from '../../../base/browser/dom.js';\n` +
            code.slice(0, at) +
            code.slice(at).replace(
              loop,
              `const owner = getActiveDocument();
          ${loop}
            if (editor.getDomNode()?.ownerDocument !== owner) continue;`,
            ),
          map: null,
        };
      }
      if (!file.includes('/vs/base/browser/')) return;
      if (file.endsWith('/dom.js')) {
        const binding = 'const { getWindow, getDocument,';
        requireSymbol(binding);
        requireSymbol('registerWindow(window) {');
        // Multiple Electron surfaces can report document.hasFocus() at
        // once. Also track input delivered within an already focused child.
        const watch = 'const disposables = new DisposableStore();';
        const start = code.indexOf('registerWindow(window) {');
        requireSymbol('let lastFocusedWindowId;');
        requireSymbol(watch);
        code =
          code.slice(0, start) +
          code.slice(start).replace(
            watch,
            `${watch}
          for (const type of windowInput) disposables.add(addDisposableListener(window,type,()=>lastFocusedWindowId=window.vscodeWindowId,true));`,
          );
        code = code.replace(
          'let lastFocusedWindowId;',
          `let lastFocusedWindowId;
          const windowInput=['focusin','pointerdown','keydown','beforeinput','compositionstart','paste','copy','cut'];
          for (const type of windowInput) mainWindow.addEventListener(type,()=>lastFocusedWindowId=mainWindow.vscodeWindowId,true);`,
        );
        return {
          code: code.replace(binding, 'const { registerWindow, getWindow, getDocument,') + '\nexport { registerWindow };',
          map: null,
        };
      }
      if (file.endsWith('/domStylesheets.js')) {
        requireSymbol('const globalStylesheets = new Map()');
        requireSymbol('function cloneGlobalStyleSheet(globalStylesheet, globalStylesheetClones, targetWindow)');
        return {
          code:
            code +
            `
          import { registerWindow } from './dom.js';
          import { ensureCodeWindow } from './window.js';
          let nextWindowId = 2;
          export function attachEditorWindow(target) {
            ensureCodeWindow(target, nextWindowId++);
            const store = new DisposableStore();
            try {
              store.add(registerWindow(target));
              for (const [sheet, clones] of globalStylesheets) store.add(cloneGlobalStyleSheet(sheet, clones, target));
              return store;
            } catch (error) {
              store.dispose();
              throw error;
            }
          }
        `,
          map: null,
        };
      }
    },
  };
}

function transforms(optimizer = false): Plugin[] {
  return [
    monacoWindows(),
    ...builds.flatMap(({ id, transform, optimize, pre }) =>
      !transform || (optimizer && !optimize)
        ? []
        : [
            {
              name: 'plugin-transform-' + id,
              enforce: pre ? ('pre' as const) : undefined,
              transform(code: string, path: string) {
                const result = transform(code, path);
                return result === null ? null : { code: result, map: null };
              },
            },
          ],
    ),
  ];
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

// The UI's build loads only the active locale chunk dynamically
// (src/i18n/renderer.ts and src/i18n/kit.renderer.ts), while the desktop
// shell (Node) and Vitest keep the synchronous entries.
function dynamicLocale(): Plugin {
  const path = (name: string) => fileURLToPath(new URL('./src/i18n/' + name, import.meta.url)).replaceAll('\\', '/');
  const entry = path('index.ts');
  const renderer = path('renderer.ts');
  return {
    name: 'dynamic-locale',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (process.env.VITEST) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved?.id.replaceAll('\\', '/') === entry) return renderer;
      return null;
    },
  };
}

// React Compiler for participating plugins (auto-memoizes components,
// handlers, and JSX without manual React.memo / useCallback). Runs in both
// the UI's build and Vitest so render-count tests verify compiled output.
const compilerPreset = reactCompilerPreset();
const compilerPlugins = builds
  .filter((entry) => entry.compiler)
  .map(({ id }) =>
    babel({
      include: new RegExp(String.raw`[\\/]plugins[\\/]${id}[\\/]ui[\\/].*\.(?:ts|tsx)$`),
      presets: [
        {
          ...compilerPreset,
          rolldown: {
            ...compilerPreset.rolldown,
            applyToEnvironmentHook: (env) => env.config.consumer === 'client' || Boolean(process.env.VITEST),
          },
        },
      ],
    }),
  );

export default defineConfig({
  // Root plugin entry points share the renderer's dependencies.
  resolve: uiResolve(
    import.meta.dirname,
    ['vitest', 'zod', 'uqr', 'monaco-editor', ...builds.flatMap((entry) => (entry.dependency ? [entry.dependency] : []))],
    [...hostExports(resolve(import.meta.dirname, '..'))].map(([name, file]) => ({
      find: new RegExp('^' + name + '$'),
      replacement: resolve(import.meta.dirname, '..', file).replaceAll('\\', '/'),
    })),
  ),
  plugins: [
    uiRuntime(),
    rendererBoundaries(resolve(import.meta.dirname, '..'), pluginImports),
    dynamicLocale(),
    // Panels, panes and preview bodies use a real mount with rollback in the registry.
    // A self-accepting Fast Refresh boundary would bypass that owner.
    react({ refreshExclude: [/node_modules/, /\/plugins\/[a-z][a-z0-9]*\/ui\/(?:index|previewBody|paneBody)\.tsx$/] }),
    ...compilerPlugins,
    brand(),
    desktopOnly(),
    bundledLicenses(),
    assets(),
    ...transforms(),
    katexWoff2(),
    monacoWithoutMaps(),
    preloadWasm(),
  ],
  worker: { plugins: () => [monacoWithoutMaps()] },
  optimizeDeps: { rolldownOptions: { plugins: transforms(true) } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    chunkSizeWarningLimit: 2000,
    // Claim startup dependencies first. Otherwise a lazy SDK group can pull
    // its own consumers into the window via a shared dependency.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor', tags: ['$initial'], test: /[\\/]node_modules[\\/]/ },
            { name: 'workbench', tags: ['$initial'] },
            ...lazySdkGroups.map((group) => ({ name: 'sdk-' + group, test: sdkModule(group) + '.ts' })),
          ],
        },
      },
    },
    // Licenses of the bundled dependencies, shipped with the UI in the desktop app.
    license: { fileName: 'licenses.md' },
  },
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../plugins', import.meta.url)),
        fileURLToPath(new URL('../packages', import.meta.url)),
      ],
    },
    host: '127.0.0.1',
    port: desktopHmrPort,
    strictPort: true,
    ws: {
      protocol: 'ws',
      host: '127.0.0.1',
      clientPort: desktopHmrPort,
    },
  },
  test: {
    // The diagram tests replace the engine used by the shared views. Resolve
    // it from its owner so the mock and the dynamic import have one identity.
    alias: {
      ...Object.fromEntries(
        Array.from(hostExports(resolve(import.meta.dirname, '..'), 'test'), ([name, path]) => [
          name,
          resolve(import.meta.dirname, '..', path),
        ]),
      ),
      mermaid: createRequire(new URL('../packages/session-views/package.json', import.meta.url)).resolve('mermaid'),
    },
    include: ['src/**/*.test.{ts,tsx}', '../plugins/*/ui/__tests__/**/*.test.{ts,tsx}'],
    setupFiles: ['src/__tests__/setup.ts'],
    server: { deps: { inline: [...uiTestServer().deps.inline, /monaco-editor\/esm\/vs\/base\/browser\/(dom|domStylesheets)\.js$/] } },
  },
});
