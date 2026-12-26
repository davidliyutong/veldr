import { describe, expect, it } from 'vitest';
import { appPlugins } from '../../app/plugins';
import {
  MAX_KEPT_CHAT_PANES,
  MAX_KEPT_FILE_PANES,
  MAX_PROTECTED_CHAT_PANES,
  planMountedPanes,
  poolOf,
  type PlacedPane,
} from '../../workbench/keptPanes';
import * as L from '../../core/layout';
import { avExt, mediaExt, staticMediaExt } from '@workspace/terminal/links';
import { withPlugins } from '../fixtures';

const place = (leaf: L.Leaf, m = 'm'): PlacedPane => ({ m, leaf, pane: L.paneKey(leaf)!, rect: { x: 0, y: 0, w: 1, h: 1 } });
const term = (terminal: string, m?: string) => place({ terminal }, m);
const editor = (id: string, path = '/src/app.ts'): L.PluginLeaf => ({ view: { id, plugin: 'files', kind: 'editor', path } });
const chat = (id: string): L.PluginLeaf => ({ view: { id, plugin: 'chat', kind: 'chat', chat: id } });

describe('kept panes', () => {
  withPlugins(appPlugins);

  it('uses the last committed placements and resolves each open pane on its own machine', () => {
    const a = term('a');
    const b = term('b');
    const file = place(editor('editor'));
    const other = term('a', 'n');
    const working = place(chat('chat'));
    const renamed = editor('editor', '/new.ts');
    const resolve = (k: { m: string; pane: string }) =>
      k.pane === file.pane ? renamed : ([a, b, other, working].find((p) => p.m === k.m && p.pane === k.pane)?.leaf ?? null);
    const first = planMountedPanes([], [a, file, working], 6, resolve);
    expect(first.hidden).toEqual([]);
    const second = planMountedPanes(first.recent, [b, other], 6, resolve);
    expect(second.hidden).toEqual([a, { ...file, leaf: renamed }, working]);
    // A speculative switch that would evict everything never committed.
    expect(planMountedPanes(second.recent, [], 0, () => null).hidden).toEqual([]);
    const next = planMountedPanes(second.recent, [a], 6, (k) => (k.pane === file.pane || k.pane === working.pane ? null : resolve(k)));
    expect(next.hidden).toEqual([b, other]);
    expect(planMountedPanes(next.recent, [b], 1, resolve).hidden).toEqual([a]);
    expect(planMountedPanes(next.recent, [], 0, resolve).hidden).toEqual([]);
  });

  it('applies independent bounds to hidden terminals, documents, idle and active conversations', () => {
    const group = (n: number, build: (id: string) => PlacedPane) => Array.from({ length: n + 3 }, (_, i) => build(String(i)));
    const terminals = group(6, (id) => term('t' + id));
    const files = group(MAX_KEPT_FILE_PANES, (id) => place(editor('file' + id)));
    const busy = group(MAX_PROTECTED_CHAT_PANES, (id) => place(chat('busy' + id)));
    const idle = group(MAX_KEPT_CHAT_PANES, (id) => place(chat('idle' + id)));
    const all = [...terminals, ...files, ...idle, ...busy];
    const resolve = ({ pane }: { pane: string }) => all.find((p) => p.pane === pane)?.leaf ?? null;
    const { recent } = planMountedPanes([], all, 6, resolve);
    const { hidden } = planMountedPanes(recent, [], 6, resolve, (_, v) => v.id.startsWith('busy'));
    expect(hidden).toEqual([
      ...terminals.slice(0, 6),
      ...files.slice(0, MAX_KEPT_FILE_PANES),
      ...idle.slice(0, MAX_KEPT_CHAT_PANES),
      ...busy.slice(0, MAX_PROTECTED_CHAT_PANES),
    ]);
  });

  it('honours the installed pane declarations and never keeps streaming media hidden', () => {
    for (const path of ['/src/app.ts', '/docs/README.md', '/photo.png', '/doc.pdf', '/diagram.SVG']) {
      expect(poolOf(editor('a', path))).toBe('document');
      expect(poolOf({ preview: { id: 'p', path } })).toBe('document');
    }
    for (const ext of 'mp4 webm mov m4v mkv ogv mp3 wav ogg flac m4a aac opus'.split(' ')) {
      const path = '/clip.' + ext;
      expect(avExt.test(path) && mediaExt.test(path) && !staticMediaExt.test(path), path).toBe(true);
      expect(poolOf(editor('a', path))).toBeUndefined();
      expect(poolOf({ preview: { id: 'p', path } })).toBeUndefined();
    }
    expect(staticMediaExt.test('/doc.pdf') && mediaExt.test('/doc.pdf') && staticMediaExt.test('/photo.webp')).toBe(true);
    expect(poolOf({ view: { id: 'd', plugin: 'git', kind: 'diff', repo: '/repo', path: 'a.ts', mode: 'worktree' } })).toBe('document');
    expect(poolOf({ view: { id: 'g', plugin: 'git', kind: 'graph', repo: '/repo' } })).toBe('document');
    expect(poolOf({ view: { id: 'c', plugin: 'files', kind: 'compare', left: '/a', right: '/b' } })).toBe('document');
    expect(poolOf({ view: { id: 'db', plugin: 'databases', kind: 'explorer', connId: 'pg' } })).toBe('document');
    expect(poolOf(chat('c1'))).toBe('conversation');
    expect(poolOf(chat(''))).toBeUndefined();
  });
});
