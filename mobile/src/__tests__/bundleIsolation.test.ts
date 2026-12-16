// Keep the first offending import chain for diagnosis. Production builds
// also check Vite's resolved graph after plugins and aliases are applied.
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { extractImports, parseSource, resolveTsSpecifier } from '../../../backend/scripts/import-graph.ts';
import { workspaceExports } from '../../../scripts/lib/workspace.mts';
import { blockedClientModule } from '../../../scripts/client-boundaries.mts';

it('resolves static and lazy imports without desktop state or plugin services', () => {
  const root = resolve(process.cwd(), '..');
  const forbidden = blockedClientModule('mobile');
  const workspace = workspaceExports(root);
  const known = new Set<string>();
  const seen = new Set<string>();
  const deferred = new Map<string, string[]>();
  function visit(file: string, chain: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    if (file.startsWith('../') || forbidden(file)) throw Error([...chain, file].join(' -> '));
    // Styles and data are dependencies too. Check their owner before stopping
    // at a leaf. Vite follows imports introduced by loaders and stylesheets.
    if (!/\.[cm]?[jt]sx?$/.test(file)) return;
    const source = parseSource(readFileSync(resolve(root, file), 'utf8'), file);
    for (const { specifier, typeOnly, dynamic } of extractImports(source)) {
      if (typeOnly) continue;
      const path = specifier.replace(/[?#].*$/, '');
      const next =
        workspace.get(path) ??
        resolveTsSpecifier(file, path, known, undefined, root) ??
        (/^\.\.?\//.test(path) ? posix.join(posix.dirname(file), path) : undefined);
      if (!next) continue;
      if (dynamic) {
        if (!deferred.has(next)) deferred.set(next, [...chain, file]);
      } else visit(next, [...chain, file]);
    }
  }
  visit('mobile/src/main.tsx', []);
  // A user can remove a pairing before opening either a chat or a terminal.
  for (const owner of [
    '@workspace/conversation/drafts',
    '@workspace/conversation/scrollState',
    '@workspace/session-views/terminalPreview/state',
  ]) {
    expect(seen.has(workspace.get(owner)!), owner).toBe(true);
  }
  for (const [entry, chain] of deferred) visit(entry, chain);
  expect(seen.has('packages/terminal/src/panes.ts')).toBe(true);
  expect(seen.has(workspace.get('@workspace/ui/tokens.css')!)).toBe(true);
  expect(seen.has('spec/generated/session.json')).toBe(true);
});
