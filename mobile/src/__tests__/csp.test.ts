// The Content-Security-Policy the static PWA is served with
// (mobile/public/_headers, SECURITY.md): scripts of its own origin, and
// compiling WebAssembly (the terminal emulator, packages/terminal/src/vt) but no eval nor
// inline script; stylesheets of its own origin, and inline style attributes
// (KaTeX's formulas lay out with them) but no inline style elements.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The tests run in mobile/ (pnpm -C mobile test).
const HEADERS = readFileSync(resolve(process.cwd(), 'public/_headers'), 'utf8');

/** The policy of every path (the `/*` block), directive by directive. */
function policy(): Map<string, string[]> {
  const block = HEADERS.split(/\n(?=\S)/).find((b) => b.startsWith('/*\n'));
  const line = block?.split('\n').find((l) => l.trim().startsWith('Content-Security-Policy:'));
  expect(line, 'a Content-Security-Policy for every path').toBeDefined();
  const value = line!.trim().slice('Content-Security-Policy:'.length).trim();
  const out = new Map<string, string[]>();
  for (const d of value.split(';')) {
    const [name, ...sources] = d.trim().split(/\s+/);
    if (!name) continue;
    expect(out.has(name), `${name} once`).toBe(false);
    out.set(name, sources);
  }
  return out;
}

describe('the PWA’s Content-Security-Policy', () => {
  it('is exactly this policy', () => {
    expect(Object.fromEntries(policy())).toEqual({
      'default-src': ["'self'"],
      'script-src': ["'self'", "'wasm-unsafe-eval'"],
      'style-src': ["'self'"],
      'style-src-attr': ["'unsafe-inline'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'font-src': ["'self'"],
      'media-src': ["'self'", 'blob:'],
      'connect-src': ["'self'", 'https:', 'wss:'],
      'worker-src': ["'self'"],
      'manifest-src': ["'self'"],
      'object-src': ["'none'"],
      'base-uri': ["'self'"],
      'form-action': ["'self'"],
      'frame-ancestors': ["'none'"],
      'upgrade-insecure-requests': [],
    });
  });

  it('compiles WebAssembly but runs no eval or inline script, and takes no inline style element', () => {
    const p = policy();
    expect(p.get('script-src')).toContain("'wasm-unsafe-eval'");
    expect(p.get('script-src')).not.toContain("'unsafe-inline'");
    expect(p.get('script-src')).not.toContain("'unsafe-eval'");
    expect(p.get('style-src')).not.toContain("'unsafe-inline'");
    expect(p.has('style-src-elem')).toBe(false);
    expect(HEADERS).not.toContain("'unsafe-eval'");
    for (const [name, sources] of p) if (name !== 'style-src-attr') expect(sources, name).not.toContain("'unsafe-inline'");
  });
});
