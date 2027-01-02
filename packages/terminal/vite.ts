// Shared asset and source map handling for desktop and mobile.
import type { Plugin } from 'vite';

// Preloads the terminal emulator WebAssembly binary in index.html so the
// browser fetches it in parallel with the entry script rather than waiting
// until TerminalView mounts and evaluates the wasm URL.
export function preloadWasm(): Plugin {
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
              attrs: {
                rel: 'preload',
                href: `/${wasm}`,
                as: 'fetch',
                crossorigin: '',
              },
              injectTo: 'head',
            },
          ],
        };
      },
    },
  };
}

// KaTeX's stylesheet offers each font as woff2, woff and ttf. Every browser
// the UI runs in reads woff2, so the others stay out of the bundle (and the
// binary that embeds it). Runs before Vite resolves the stylesheet's URLs.
export function katexWoff2(): Plugin {
  return {
    name: 'katex-woff2',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css$/.test(id)) return;
      return code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, '');
    },
  };
}

// Chunks made only of packages' code are shipped without source maps:
// Monaco (src/editor/monaco.ts), the code grammars and their highlighter
// (src/highlight; a grammar is data), KaTeX. Their maps would be most of
// the embedded UI's size, for code that is not ours. A chunk with a module
// of the app keeps its map.
export function monacoWithoutMaps(): Plugin {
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
