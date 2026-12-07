// Vite plugins of the web UI's build that the Mobile PWA's build, which
// bundles the web UI's modules too, uses as well (../mobile/vite.config.ts).
import type { Plugin } from 'vite';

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
// Monaco (src/plugins/monaco.ts), the code grammars and their highlighter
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
