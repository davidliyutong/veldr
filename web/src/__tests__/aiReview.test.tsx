// @vitest-environment jsdom
// Git hunk-by-hunk AI review: hunk identity (hunks.ts), the review cards'
// view zones (DiffReview.tsx ReviewZones), and where the cache shows and
// clears (DiffReview's toolbar and cards, BatchReview's header).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { builtinDefaults, useSettings } from '../settings';
import { useStore } from '../state/store';
import { gitApi } from '../plugins/git/api';
import { definePlugins } from '../plugins/registry';
import { aiPlugin } from '../plugins/ai';
import { BatchReviewButton } from '../plugins/ai/BatchReview';
import {
  cachedBadge,
  DiffHunkOverlay,
  DiffToolbarReview,
  relativeAge,
  reviewSource,
  ReviewZones,
  ZONE_MAX_PX,
  ZONE_MIN_PX,
  type ZoneEditor,
} from '../plugins/ai/DiffReview';
import { computeRawLineChanges, extractReviewHunks, type ReviewHunk } from '../plugins/ai/hunks';
import { useAi } from '../plugins/ai/state';
import { useProviders } from '../ai/providers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

const waitUntil = async (fn: () => void) => {
  await vi.waitFor(
    async () => {
      await flush();
      fn();
    },
    { timeout: 5000 },
  );
};

const ready = { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true };
const status = {
  tasks: {
    commit: ready,
    review: ready,
    explain: ready,
    translate: ready,
    polish: ready,
    complete: { ready: false, provider: 'local_llama_fim' as const, model: '', cloud: false },
    speech: { ready: false, provider: 'local_speech' as const, model: '', cloud: false },
  },
  providers: [],
  engines: { llama: { available: false }, speech: { available: false } },
  models: [],
  cache: { entries: 0, bytes: 0, maxBytes: 1 << 30, ttlDays: 30 },
};

/** A ResizeObserver whose observations the test reports. */
class FakeResizeObserver {
  static all: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(private readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
  }
  static resize(el: Element) {
    for (const ro of FakeResizeObserver.all) if (ro.targets.has(el)) ro.cb([{ target: el } as ResizeObserverEntry], ro as never);
  }
}

const setHeight = (el: HTMLElement, px: number) => Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => px });

/** A modified editor's view zones as Monaco keeps them. */
function fakeZoneEditor() {
  const zones = new Map<string, { afterLineNumber: number; heightInPx?: number; domNode: HTMLElement }>();
  const log = { added: [] as string[], removed: [] as string[], laidOut: [] as string[] };
  let next = 1;
  const editor: ZoneEditor = {
    changeViewZones: (cb) =>
      cb({
        addZone: (z) => {
          const id = `z${next++}`;
          zones.set(id, z as never);
          log.added.push(id);
          return id;
        },
        removeZone: (id) => {
          zones.delete(id);
          log.removed.push(id);
        },
        layoutZone: (id) => {
          log.laidOut.push(id);
        },
      }),
  };
  return { editor, zones, log };
}

/** A diff editor over two texts, with Monaco's zones, widgets and decorations. */
function fakeDiffEditor(texts: { left: string; right: string }, lineChanges: unknown[] = []) {
  const { editor: zoneEditor, zones, log } = fakeZoneEditor();
  const widgets = new Map<string, { getDomNode(): HTMLElement }>();
  const mod = {
    ...zoneEditor,
    getModel: () => ({ getValue: () => texts.right }),
    createDecorationsCollection: () => ({ clear() {} }),
    onMouseDown: () => ({ dispose() {} }),
    addContentWidget: (w: { getId(): string; getDomNode(): HTMLElement }) => widgets.set(w.getId(), w),
    removeContentWidget: (w: { getId(): string }) => widgets.delete(w.getId()),
    revealLineInCenter: vi.fn(),
  };
  const diff = {
    // Not consulted: hunks come from the models' texts.
    getLineChanges: () => lineChanges,
    getOriginalEditor: () => ({ getModel: () => ({ getValue: () => texts.left }) }),
    getModifiedEditor: () => mod,
  };
  const monaco = {
    Range: class {
      constructor(
        public a: number,
        public b: number,
        public c: number,
        public d: number,
      ) {}
    },
    editor: { MouseTargetType: { GUTTER_GLYPH_MARGIN: 2 }, ContentWidgetPositionPreference: { ABOVE: 1, EXACT: 0 } },
  };
  return { diff, monaco, zones, log, widgets };
}

const ctxOf = (f: ReturnType<typeof fakeDiffEditor>, texts: { left: string; right: string }, diffVersion = 1) => ({
  machine: 'local',
  pane: 'p1',
  repo: '/repo',
  path: 'src/a.ts',
  mode: 'worktree' as const,
  binary: false,
  tooLarge: false,
  ready: true,
  inline: false,
  fold: true,
  leftText: texts.left,
  rightText: texts.right,
  monaco: f.monaco as never,
  editor: f.diff as never,
  diffVersion,
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const reviewResponse = (items: unknown[]) =>
  json({ task: 'review', provider: 'openai', model: 'gpt-4.1-mini', promptVersion: 'v1', items, durationMs: 1 });
const filesResponse = (files: Array<{ path: string; entries: number }>) =>
  json({
    totalEntries: files.reduce((n, f) => n + f.entries, 0),
    totalBytes: 0,
    maxBytes: 1 << 30,
    ttlDays: 30,
    scopes: [],
    files: files.map((f) => ({ ...f, bytes: 100 * f.entries, lastAccessedAt: 1 })),
    filesTruncated: false,
  });

const cachedItem = (h: ReviewHunk, summary: string, createdAt = Date.now() - 3 * 3_600_000) => ({
  path: 'src/a.ts',
  hunkId: h.hunkId,
  contentHash: h.contentHash,
  status: 'cached',
  summary,
  model: 'gpt-4.1-mini',
  createdAt,
});

beforeEach(() => {
  definePlugins([aiPlugin]);
  const values: Record<string, { value: unknown; source: 'default' | 'global' }> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) values[k] = { value: v, source: 'default' };
  values['plugins.ai.enabled'] = { value: true, source: 'global' };
  useSettings.setState({ values: values as never, viewOnly: false });
  useAi.setState({ status: status as never, statusLoading: false, statusError: undefined, overlay: undefined });
  useStore.setState({ viewOnly: false });
  FakeResizeObserver.all = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const text = (lines: string[]) => lines.join('\n') + '\n';
/** base with `line 10` replaced (the change X) and, optionally, lines inserted at the top. */
const withX = (lines: string[]) => lines.map((l) => (l === 'line 10' ? 'line ten' : l));

describe('hunk identity', () => {
  it('keeps a hunk’s id and hashes when its lines move, and changes its id in another file', async () => {
    const [h] = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(withX(base)) });
    const shifted = ['import x;', 'import y;', 'import z;', ...base];
    const moved = await extractReviewHunks({ path: 'src/a.ts', leftText: text(shifted), rightText: text(withX(shifted)) });
    expect(moved).toHaveLength(1);
    expect(moved[0]!.newStart).toBe(h!.newStart + 3);
    expect(moved[0]!.hunkId).toBe(h!.hunkId);
    expect(moved[0]!.contentHash).toBe(h!.contentHash);
    expect(h!.hunkId).toMatch(/^h-[a-f0-9]{16}$/);

    const [other] = await extractReviewHunks({ path: 'src/b.ts', leftText: text(base), rightText: text(withX(base)) });
    expect(other!.contentHash).toBe(h!.contentHash);
    expect(other!.hunkId).not.toBe(h!.hunkId);
  });

  it('gives the same change the same hashes unstaged and staged, also when other edits stay unstaged nearby', async () => {
    // The working tree has X (line 10) and Y (two lines after it); HEAD and the index have neither.
    const worktree = withX(base).map((l) => (l === 'line 12' ? 'line twelve' : l));
    const unstagedBefore = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(worktree) });
    // `git add -p` stages X only: the staged diff is HEAD → index (X), the unstaged one index → worktree (Y).
    const index = withX(base);
    const staged = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(index) });
    const unstagedAfter = await extractReviewHunks({ path: 'src/a.ts', leftText: text(index), rightText: text(worktree) });

    const x = unstagedBefore.find((h) => h.diffText === '-line 10\n+line ten')!;
    const y = unstagedBefore.find((h) => h.diffText === '-line 12\n+line twelve')!;
    expect(staged).toHaveLength(1);
    expect([staged[0]!.hunkId, staged[0]!.contentHash]).toEqual([x.hunkId, x.contentHash]);
    expect(unstagedAfter).toHaveLength(1);
    expect([unstagedAfter[0]!.hunkId, unstagedAfter[0]!.contentHash]).toEqual([y.hunkId, y.contentHash]);
    // Their surroundings differ (prompt context only).
    expect(staged[0]!.contextHash).not.toBe(x.contextHash);
  });

  it('makes no hunk of whitespace-only edits or line endings, and hashes changed lines without trailing whitespace', async () => {
    expect(computeRawLineChanges('a\n  b\nc\n', 'a\n\tb   \nc\n')).toEqual([]);
    expect(await extractReviewHunks({ path: 'a.ts', leftText: 'a\r\nb\r\nc\r\n', rightText: 'a\nb\nc\n' })).toEqual([]);
    expect(computeRawLineChanges('a\n  b\n', 'a\nb\n', { ignoreTrimWhitespace: false })).toHaveLength(1);

    const [crlf] = await extractReviewHunks({ path: 'a.ts', leftText: 'x\r\nold  \r\ny\r\n', rightText: 'x\r\nnew\t\r\ny\r\n' });
    const [lf] = await extractReviewHunks({ path: 'a.ts', leftText: 'x\nold\ny\n', rightText: 'x\nnew\ny\n' });
    expect(crlf!.diffText).toBe('-old\n+new');
    expect([crlf!.hunkId, crlf!.contentHash]).toEqual([lf!.hunkId, lf!.contentHash]);

    // A re-indented line beside a real change stays out of the hunk.
    const [mixed] = await extractReviewHunks({ path: 'a.ts', leftText: 'a\n  keep\nold\nz\n', rightText: 'a\n    keep\nnew\nz\n' });
    expect(mixed!.diffText).toBe('-old\n+new');
  });

  it('tells identical hunks of one file apart by ~2, ~3 in order', async () => {
    const left = 'a\nb\nc\nd\ne\n';
    const right = 'a\nLOG\nb\nc\nLOG\nd\ne\nLOG\n';
    const hunks = await extractReviewHunks({ path: 'a.ts', leftText: left, rightText: right });
    expect(hunks).toHaveLength(3);
    expect(new Set(hunks.map((h) => h.contentHash)).size).toBe(1);
    expect(hunks[1]!.hunkId).toBe(`${hunks[0]!.hunkId}~2`);
    expect(hunks[2]!.hunkId).toBe(`${hunks[0]!.hunkId}~3`);
  });

  it('gives the open diff and batch review the same hunks for the same texts', async () => {
    const texts = {
      left: text(base),
      right: text(
        withX(base)
          .map((l) => (l === 'line 20' ? '  line 20' : l))
          .concat('added'),
      ),
    };
    const bodies: Array<{ cacheOnly?: boolean; scope: string; files: Array<{ hunks: unknown[] }> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([]);
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return reviewResponse([]);
    });
    // Monaco's own line changes (here deliberately wrong) do not decide the hunks.
    const f = fakeDiffEditor(texts, [
      { originalStartLineNumber: 1, originalEndLineNumber: 30, modifiedStartLineNumber: 1, modifiedEndLineNumber: 31 },
    ]);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(bodies.some((b) => b.cacheOnly && b.scope === 'file')).toBe(true));
    const fromDiff = bodies.find((b) => b.scope === 'file')!.files[0]!.hunks;

    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _r, _p, source) =>
      source === 'head' ? { exists: true, text: texts.left, size: 1 } : { exists: true, text: texts.right, size: 1 },
    );
    await act(async () =>
      root.render(createElement(BatchReviewButton, { machine: 'local', repo: '/repo', mode: 'staged', files: [{ path: 'src/a.ts' }] })),
    );
    await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
    await waitUntil(() => expect(bodies.some((b) => b.cacheOnly && b.scope === 'batch')).toBe(true));
    const fromBatch = bodies.find((b) => b.scope === 'batch')!.files[0]!.hunks;

    expect(fromDiff).toHaveLength(2);
    expect(fromBatch).toEqual(fromDiff);
  });
});

describe('review view zones', () => {
  it('adds, moves and removes only what changed, and fits each zone to its card', () => {
    const { editor, zones, log } = fakeZoneEditor();
    const heights = new Map<string, number>();
    const rz = new ReviewZones(editor, heights);
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 9, estimate: 100 },
      ]),
    ).toBe(true);
    expect(log.added).toEqual(['z1', 'z2']);
    const nodeA = rz.nodes()[0]!.domNode;

    // b moves, c opens, a stays as it is.
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 12, estimate: 100 },
        { key: 'c', afterLine: 20, estimate: 100 },
      ]),
    ).toBe(true);
    expect(log.added).toEqual(['z1', 'z2', 'z3']);
    expect(log.removed).toEqual([]);
    expect(log.laidOut).toEqual(['z2']);
    expect(zones.get('z2')!.afterLineNumber).toBe(12);
    expect(rz.nodes()[0]!.domNode).toBe(nodeA);
    // Nothing changed: nothing touched.
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 12, estimate: 100 },
        { key: 'c', afterLine: 20, estimate: 100 },
      ]),
    ).toBe(false);
    expect(log.laidOut).toEqual(['z2']);

    // The card's height (plus the host's padding) is the zone's, from when it is attached.
    const card = document.createElement('div');
    nodeA.appendChild(card);
    setHeight(card, 150);
    rz.cardRef('a')(card);
    expect(zones.get('z1')!.heightInPx).toBe(160);
    expect(rz.cardRef('a')).toBe(rz.cardRef('a'));

    // Markdown rendering late grows the card: the zone follows, up to its maximum.
    setHeight(card, 900);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MAX_PX);
    setHeight(card, 20);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MIN_PX);
    // Not laid out (a folded region): the height stays.
    setHeight(card, 0);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MIN_PX);

    // Closed and opened again: the measured height comes back at once.
    setHeight(card, 200);
    FakeResizeObserver.resize(card);
    rz.sync([
      { key: 'b', afterLine: 12, estimate: 100 },
      { key: 'c', afterLine: 20, estimate: 100 },
    ]);
    expect(log.removed).toEqual(['z1']);
    rz.sync([
      { key: 'a', afterLine: 3, estimate: 100 },
      { key: 'b', afterLine: 12, estimate: 100 },
      { key: 'c', afterLine: 20, estimate: 100 },
    ]);
    expect(zones.get('z4')!.heightInPx).toBe(210);

    rz.setWidth(500);
    expect(rz.nodes()[0]!.domNode.style.getPropertyValue('--ai-zone-card-max')).toBe('480px');
    rz.dispose();
    expect(zones.size).toBe(0);
  });

  it('keeps a wheel over a card that can scroll from the editor', () => {
    const { editor } = fakeZoneEditor();
    const rz = new ReviewZones(editor);
    rz.sync([{ key: 'a', afterLine: 1, estimate: 100 }]);
    const zoneNode = rz.nodes()[0]!.domNode;
    const editorDom = document.createElement('div');
    editorDom.appendChild(zoneNode);
    document.body.appendChild(editorDom);
    const card = document.createElement('div');
    card.style.overflowY = 'auto';
    const inner = document.createElement('p');
    card.appendChild(inner);
    zoneNode.appendChild(card);
    Object.defineProperty(card, 'scrollHeight', { configurable: true, get: () => 600 });
    Object.defineProperty(card, 'clientHeight', { configurable: true, get: () => 300 });
    rz.cardRef('a')(card);

    const seen = vi.fn();
    editorDom.addEventListener('wheel', seen);
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }));
    expect(seen).not.toHaveBeenCalled();
    // At its top, scrolling up belongs to the editor.
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
    rz.dispose();
    editorDom.remove();
  });

  it('opens cached cards in zones without re-creating the others when one closes or the diff moves', async () => {
    const texts = { left: 'a\noldA\nc\nd\noldB\nf\n', right: 'a\nnewA\nc\nd\nnewB\nf\n' };
    const hunks = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([{ path: 'src/a.ts', entries: 2 }]);
      return reviewResponse(hunks.map((h, i) => cachedItem(h, `Explains ${i}`)));
    });
    const f = fakeDiffEditor(texts);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(f.zones.size).toBe(2));
    expect(f.log.added).toHaveLength(2);
    const [first, second] = [...f.zones.values()];
    expect(first!.domNode.textContent).toContain('Explains 0');
    expect(second!.domNode.textContent).toContain('Explains 1');
    // The card renders as Markdown inside the zone and says it is cached and when, and which provider and model wrote it.
    expect(first!.domNode.querySelector('.ai-viewzone-card .markdown')).toBeTruthy();
    expect(first!.domNode.querySelector('.ai-review-cached')!.textContent).toBe(`Cached · ${relativeAge(Date.now() - 3 * 3_600_000)}`);
    expect(first!.domNode.querySelector('.ai-review-source')!.textContent).toBe('openai · gpt-4.1-mini');

    // Closing the first card removes its zone only.
    const close = [...first!.domNode.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Close')!;
    await act(async () => close.click());
    await waitUntil(() => expect(f.zones.size).toBe(1));
    expect(f.log.added).toHaveLength(2);
    expect([...f.zones.values()][0]).toBe(second);

    // Lines added above both: the open card's zone moves with its hunk, nothing is re-created.
    const moved = { left: 'top\n' + texts.left, right: 'top\n' + texts.right };
    Object.assign(texts, moved);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, moved, 2) })));
    await waitUntil(() => expect(second!.afterLineNumber).toBe(hunks[1]!.anchorLine + 1));
    expect(f.log.added).toHaveLength(2);
    expect(f.log.removed).toHaveLength(1);
  });
});

describe('review cache visibility', () => {
  it('cachedBadge says when, and nothing for fresh or joined explanations; every explanation names its provider and model', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const item = { path: 'a.ts', hunkId: 'h-1', contentHash: 'a'.repeat(64), summary: 's', provider: 'oai', model: 'gpt-4.1-mini' };
    expect(cachedBadge({ ...item, status: 'cached', createdAt: now - 2 * 86_400_000 }, now)!.label).toBe(
      `Cached · ${relativeAge(now - 2 * 86_400_000, now)}`,
    );
    expect(relativeAge(now - 2 * 86_400_000, now, 'en')).toBe('2 days ago');
    expect(relativeAge(now - 5 * 60_000, now, 'zh-CN')).toBe('5分钟前');
    expect(cachedBadge({ ...item, status: 'ok' }, now)).toBeUndefined();
    expect(cachedBadge({ ...item, status: 'joined' }, now)).toBeUndefined();
    // The provider by its name in the registry (its id when it is not listed).
    useProviders.setState({ providers: [{ id: 'oai', type: 'openai', name: 'Work OpenAI' } as never] });
    try {
      for (const status of ['ok', 'joined', 'cached'] as const)
        expect(reviewSource({ ...item, status })).toBe('Work OpenAI · gpt-4.1-mini');
      // An agent on its own default model that named none: the entry alone.
      expect(reviewSource({ ...item, status: 'ok', model: '' })).toBe('Work OpenAI');
      expect(reviewSource({ ...item, status: 'error', summary: undefined, reason: 'provider_error' })).toBeUndefined();
    } finally {
      useProviders.setState({ providers: [] });
    }
  });

  it('shows the file’s cached explanations in the toolbar and clears them', async () => {
    const texts = { left: 'a\nold\nc\n', right: 'a\nnew\nc\n' };
    const [h] = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    let entries = 3;
    const deletes: unknown[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') {
        deletes.push(JSON.parse(String(init.body)));
        const removed = entries;
        entries = 0;
        return json({ ok: true, removed });
      }
      if (!init?.body) {
        expect(String(url)).toBe('/api/p/ai/cache?machine=local&repo=%2Frepo&path=src%2Fa.ts');
        return filesResponse(entries ? [{ path: 'src/a.ts', entries }] : []);
      }
      return reviewResponse(entries ? [cachedItem(h!, 'Cached text')] : []);
    });
    const toast = vi.spyOn(useStore.getState(), 'toast');
    const f = fakeDiffEditor(texts);
    const ctx = ctxOf(f, texts);
    const render = () =>
      act(async () =>
        root.render(createElement(Fragment, null, createElement(DiffToolbarReview, { ctx }), createElement(DiffHunkOverlay, { ctx }))),
      );
    await render();
    const btn = () => host.querySelector('.ai-review-cache-btn') as HTMLButtonElement;
    await waitUntil(() => expect(btn().textContent).toBe('Cached 3'));
    expect(btn().disabled).toBe(false);
    expect(btn().title).toContain('3 cached explanations for this file');

    await act(async () => btn().click());
    await waitUntil(() => expect(btn().textContent).toBe('Cached 0'));
    expect(deletes).toEqual([{ scope: 'file', machine: 'local', repo: '/repo', path: 'src/a.ts' }]);
    expect(btn().disabled).toBe(true);
    expect(toast).toHaveBeenCalledWith('Cleared 3 cached explanations.');
    expect(f.zones.size).toBe(0);

    // A viewer sees the count but cannot clear.
    entries = 2;
    await act(async () => useStore.setState({ viewOnly: true }));
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    await waitUntil(() => expect(btn().textContent).toBe('Cached 2'));
    expect(btn().disabled).toBe(true);
  });

  it('shows and clears the cached explanations of a batch’s files', async () => {
    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _r, path, source) =>
      source === 'head' ? { exists: true, text: `a\nold ${path}\nc\n`, size: 1 } : { exists: true, text: `a\nnew ${path}\nc\n`, size: 1 },
    );
    let cached = 4;
    const deletes: Array<{ path: string }> = [];
    const gets: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body));
        deletes.push(body);
        cached = 0;
        return json({ ok: true, removed: 2 });
      }
      if (!init?.body) {
        gets.push(String(url));
        return filesResponse(
          cached
            ? [
                { path: 'src/a.ts', entries: 3 },
                { path: 'src/b.ts', entries: 1 },
              ]
            : [],
        );
      }
      const body = JSON.parse(String(init.body));
      const items = body.files.flatMap((file: { path: string; hunks: Array<{ hunkId: string; contentHash: string }> }) =>
        file.hunks.map((h) =>
          file.path === 'src/a.ts'
            ? {
                path: file.path,
                hunkId: h.hunkId,
                contentHash: h.contentHash,
                status: 'cached',
                summary: 'Old',
                model: 'm',
                createdAt: Date.now() - 60_000,
              }
            : body.cacheOnly
              ? { path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'unavailable', reason: 'cache_miss' }
              : { path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'joined', summary: 'Fresh', model: 'm' },
        ),
      );
      return reviewResponse(items);
    });
    await act(async () =>
      root.render(
        createElement(BatchReviewButton, {
          machine: 'local',
          repo: '/repo',
          mode: 'staged',
          files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
        }),
      ),
    );
    await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
    const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement;
    await waitUntil(() => expect(dialog().querySelector('.ai-batch-cache')?.textContent).toContain('4 cached'));
    expect(gets).toEqual(['/api/p/ai/cache?machine=local&repo=%2Frepo&path=src%2Fa.ts&path=src%2Fb.ts']);
    // The cached item says so; the joined one reads as reviewed; each names
    // the provider and model that wrote it, the header what the batch ran on.
    expect(dialog().textContent).toContain('Cached · 1 minute ago');
    expect(dialog().textContent).toContain('Reviewed');
    expect([...dialog().querySelectorAll('.ai-review-card .ai-review-source')].map((e) => e.textContent)).toEqual([
      'openai · m',
      'openai · m',
    ]);
    expect(dialog().querySelector('.ai-overlay-head .ai-review-source')!.textContent).toBe('openai · gpt-4.1-mini');
    // Items name their file and line, not internal ids.
    expect(dialog().textContent).toContain('src/a.ts:2');
    expect(dialog().textContent).not.toContain('h-');

    const clear = [...dialog().querySelectorAll('.ai-batch-cache button')].find((b) => b.textContent === 'Clear') as HTMLButtonElement;
    await act(async () => clear.click());
    await waitUntil(() => expect(dialog().querySelector('.ai-batch-cache')?.textContent).toContain('0 cached'));
    expect(deletes.map((d) => d.path).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(dialog().textContent).not.toContain('Cached ·');
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });
});
