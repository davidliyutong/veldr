// Transitive bundle isolation for the Mobile PWA (docs/architecture.md):
// mobile/src may share pure UI kit, terminal emulation, conversation core, and
// platform service tokens from web/src, but must never pull Electron desktop
// IPC modules, web/src/host/**, lib/transport, lib/portSocket, detachedWindow,
// state/terms, or plugins/registry into any chunk (static or dynamic).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const MOBILE = process.cwd();
const REPO = resolve(MOBILE, '..');
const ENTRY = resolve(MOBILE, 'src/main.tsx');

const CANDIDATES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

/** Strips line and block comments so commented-out imports are ignored. */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/** Extracts runtime module specifiers (skipping `import type` / `export type`). */
function runtimeImportSpecifiers(code: string): string[] {
  const clean = stripComments(code);
  const specs: string[] = [];
  const staticRe = /(?:^|[;\n])\s*(import|export)\s+(?!type\b)(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const m of clean.matchAll(staticRe)) {
    const spec = m[2];
    if (spec) specs.push(spec);
  }
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of clean.matchAll(dynamicRe)) {
    const spec = m[1];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(from), spec.replace(/\?.*$/, ''));
  return CANDIDATES.map((ext) => base + ext).find((p) => existsSync(p) && statSync(p).isFile());
}

function collectReachableModules(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!/\.tsx?$/.test(file)) return;
    for (const spec of runtimeImportSpecifiers(readFileSync(file, 'utf8'))) {
      const next = resolveImport(file, spec);
      if (next) walk(next);
    }
  };
  walk(entry);
  return [...seen].map((p) => relative(REPO, p).replace(/\\/g, '/')).sort();
}

describe('Mobile PWA transitive bundle isolation', () => {
  it('never reaches desktop IPC, web/src/host, lib/transport, lib/portSocket, detachedWindow, or plugins/registry', () => {
    const reachable = collectReachableModules(ENTRY);
    const forbidden = [
      /^desktop\//,
      /^web\/src\/host\//,
      /^web\/src\/lib\/transport\.ts$/,
      /^web\/src\/lib\/portSocket\.ts$/,
      /^web\/src\/(?:workbench\/)?detachedWindow\.ts$/,
      /^web\/src\/plugins\/registry\.ts$/,
      /^web\/src\/state\/terms\.ts$/,
    ];
    const violations = reachable.filter((p) => forbidden.some((re) => re.test(p)));
    expect(violations).toEqual([]);
  });
});
