// The kit (web/src/ui) is imported by the Mobile PWA and the Cloud Portal
// too: what its index reaches is bundled into both. It must not reach the
// desktop UI's hub client or store (lib/api, lib/files, state/store), which
// the dialog module's re-export of the folder helpers once pulled in through
// the kit's menu.
import { describe, expect, it } from 'vitest';

// Node's file system, without its types in the browser project; the tests
// run in the web UI's directory.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as {
  readFileSync(p: string, enc: 'utf8'): string;
  existsSync(p: string): boolean;
  statSync(p: string): { isFile(): boolean };
};

const FORBIDDEN = ['src/lib/api.ts', 'src/lib/files.ts', 'src/state/store.ts', 'src/i18n/index.ts', 'src/i18n/en.ts', 'src/i18n/zh-CN.ts'];

/** A path with its `.` and `..` segments resolved. */
function normalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '..') out.pop();
    else if (part !== '.' && part !== '') out.push(part);
  }
  return out.join('/');
}

/** The module a relative specifier names, if it is one of web/src's. */
function resolve(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = normalize(`${from.slice(0, from.lastIndexOf('/'))}/${spec}`);
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const p = base + ext;
    if (/\.tsx?$/.test(p) && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return undefined;
}

/** The modules a module loads at run time (type-only imports load nothing). */
function deps(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)(\s+type)?\s[^;]*?from\s+['"]([^'"]+)['"]/g)) {
    if (m[1]) continue;
    const r = resolve(file, m[2]);
    if (r) out.push(r);
  }
  for (const m of src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const r = resolve(file, m[1]);
    if (r) out.push(r);
  }
  return out;
}

describe('the kit’s imports', () => {
  it('never reach the desktop UI’s hub client, store, or full message catalog', () => {
    const start = 'src/ui/index.ts';
    const from = new Map<string, string | undefined>([[start, undefined]]);
    const queue = [start];
    while (queue.length) {
      const f = queue.shift()!;
      for (const d of deps(f)) {
        if (from.has(d)) continue;
        from.set(d, f);
        queue.push(d);
      }
    }
    expect(from.size).toBeGreaterThan(20);
    const reached = FORBIDDEN.filter((p) => from.has(p)).map((p) => {
      const chain: string[] = [];
      for (let f: string | undefined = p; f; f = from.get(f)) chain.push(f);
      return chain.join(' <- ');
    });
    expect(reached).toEqual([]);
  });
});
