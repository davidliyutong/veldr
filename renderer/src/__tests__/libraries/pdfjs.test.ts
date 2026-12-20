import { describe, expect, it } from 'vitest';
import { PDF_VIEW_CLASS } from '../../lib/vendor/pdfjs/assets';
import { PDF_VIEW_SCOPE, ROOT_PROPERTIES, ROOT_SET_BY_PDFJS, scopePdfViewerCss } from '../../lib/vendor/pdfjs/scope';

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };
const PDFJS_WEB = 'node_modules/pdfjs-dist/web/';

/** The preludes of a stylesheet's top-level blocks. */
function topLevel(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (depth++ === 0) out.push(text.slice(start, i).trim());
    } else if (text[i] === '}') {
      if (--depth === 0) start = i + 1;
    } else if (text[i] === ';' && depth === 0) start = i + 1;
  }
  return out;
}

describe("pdf.js's stylesheet, scoped to the PDF view", () => {
  const css = readFileSync(PDFJS_WEB + 'pdf_viewer.css', 'utf8');

  it("nests every rule of the installed version in the view's, the app's .sidebar and the page's root left alone", () => {
    // What made the left sidebar pdf.js's floating panel once a PDF was
    // shown: rules of the page as a whole.
    expect(PDF_VIEW_SCOPE).toBe(`:where(.${PDF_VIEW_CLASS})`);
    expect(topLevel(css)).toEqual(expect.arrayContaining(['.sidebar', ':root']));
    const scoped = scopePdfViewerCss(css);
    expect(scoped).toBeDefined();
    expect(topLevel(scoped!)).toEqual([PDF_VIEW_SCOPE]);
    expect(scoped).not.toMatch(/:root/);
    // The view keeps the theme's color scheme and what pdf.js sets on the
    // root: :root's rules, now the view's own (&), declare neither.
    const own = [...scoped!.matchAll(/&\s*\{([^{}]*)\}/g)].map((m) => m[1]);
    expect(own.length).toBeGreaterThan(0);
    for (const body of own) for (const name of ROOT_PROPERTIES) expect(body).not.toMatch(new RegExp(`(^|[;{\\s])${name}\\s*:`));
  });

  it('keeps off the view exactly what the viewer sets on the root', () => {
    const viewer = readFileSync(PDFJS_WEB + 'pdf_viewer.mjs', 'utf8');
    const set = [...viewer.matchAll(/docStyle\.setProperty\(\s*["'](--[\w-]+)["']/g)].map((m) => m[1]);
    expect([...new Set(set)].sort()).toEqual([...ROOT_SET_BY_PDFJS].sort());
  });

  it(":root's declarations go to the view, at the top level and in a media query; the rest nests as it is", () => {
    expect(
      scopePdfViewerCss(
        ':root { color-scheme: light dark; --viewer-container-height: 0; --page-margin: 1px }\n' +
          '.sidebar { width: 239px; background: url(a;b.svg) }\n' +
          '@media print { :root { --x: 1 } .a { color: red } }',
      ),
    ).toBe(
      `${PDF_VIEW_SCOPE} {\n& { --page-margin: 1px }\n.sidebar { width: 239px; background: url(a;b.svg) }\n` +
        '@media print { & { --x: 1 } .a { color: red } }\n}\n',
    );
  });

  it('refuses what a nested rule cannot hold, so the build fails rather than the page', () => {
    for (const bad of [
      '@import url(x.css);\n.a { color: red }',
      '@font-face { font-family: x; src: url(x.woff2) }',
      '@keyframes spin { from { opacity: 0 } }',
      ':root .a { color: red }',
      '.a { color: red',
      '.a { color: red } }',
    ])
      expect(scopePdfViewerCss(bad), bad).toBeUndefined();
  });
});
