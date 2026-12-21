// Formulas rendered by KaTeX, which is loaded with its stylesheet the first
// time one is shown, so pages that never show one do not load it.
//
// The formulas come from pane text, which programs control. KaTeX is made
// for such input as long as `trust` stays off (no \href, \url, \includegraphics,
// HTML classes or ids), and maxExpand and maxSize bound macro expansion and
// sizes.

import { LRUCache } from 'lru-cache';
import type Katex from 'katex';

let katex: Promise<typeof Katex> | undefined;

function load(): Promise<typeof Katex> {
  katex ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([m]) => m.default);
  return katex;
}

// Markdown and hover previews share one cache. Missing entries need a
// render, while null records a formula the loaded renderer rejected.
const cache = new LRUCache<string, { html: string | null }>({ max: 256 });
const mathKey = (tex: string, display: boolean) => (display ? 'D' : 'I') + tex;

export function cachedMath(tex: string, display: boolean) {
  return cache.get(mathKey(tex, display))?.html;
}

/** KaTeX's HTML for a formula, or null when it is not one KaTeX can read
 * (or KaTeX could not be loaded). */
export async function renderMath(tex: string, display: boolean): Promise<string | null> {
  const hit = cachedMath(tex, display);
  if (hit !== undefined) return hit;
  let html: string | null;
  try {
    const k = await load();
    html = k.renderToString(tex, {
      displayMode: display,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      maxExpand: 500,
      maxSize: 20,
      output: 'htmlAndMathml',
    });
  } catch {
    // A failed load is tried again next time.
    if (!(await katex?.then(() => true).catch(() => false))) {
      katex = undefined;
      return null;
    }
    html = null;
  }
  cache.set(mathKey(tex, display), { html });
  return html;
}
