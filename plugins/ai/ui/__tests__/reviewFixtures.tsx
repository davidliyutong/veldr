import { vi } from 'vitest';
import type { ZoneEditor } from '../DiffReview';
import { DiffHunkOverlay, DiffToolbarReview } from '../DiffReview';
import { render } from './fixtures';

/** A modified editor's view zones as Monaco keeps them. */
export function fakeZoneEditor() {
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

/** A diff editor over two texts, with Monaco's zones and decorations: the
 * cards' zones in `zones`, the hunks' header rows apart in `heads`. */
export function fakeDiffEditor(texts: { left: string; right: string }, lineChanges: unknown[] = []) {
  const { editor: zoneEditor, zones, log } = fakeZoneEditor();
  const heads = new Map<
    string,
    { afterLineNumber: number; ordinal?: number; heightInPx?: number; suppressMouseDown?: boolean; domNode: HTMLElement }
  >();
  let nextHead = 1;
  const mod = {
    changeViewZones: (cb: Parameters<ZoneEditor['changeViewZones']>[0]) =>
      zoneEditor.changeViewZones((acc) =>
        cb({
          ...acc,
          addZone: (z) => {
            if (!z.domNode.classList.contains('ai-hunk-head')) return acc.addZone(z);
            const id = `h${nextHead++}`;
            heads.set(id, z as never);
            return id;
          },
          removeZone: (id) => (heads.has(id) ? void heads.delete(id) : acc.removeZone(id)),
          layoutZone: (id) => (heads.has(id) ? undefined : acc.layoutZone(id)),
        }),
      ),
    getModel: () => ({ getValue: () => texts.right }),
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
    editor: { EditorOption: { lineHeight: 75 } },
  };
  /** The hunks' chips, top to bottom. */
  const chips = () =>
    [...heads.values()].sort((a, b) => a.afterLineNumber - b.afterLineNumber).map((z) => z.domNode.querySelector('button')!);
  return { diff, monaco, zones, log, heads, chips };
}

export const ctxOf = (f: ReturnType<typeof fakeDiffEditor>, texts: { left: string; right: string }, diffVersion = 1) => ({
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

export const reviewResponse = (items: unknown[], model = 'gpt-4.1-mini') =>
  Response.json({ task: 'review', provider: 'openai', model, promptVersion: 'v1', items, durationMs: 1 });
export const filesResponse = (files: Array<{ path: string; entries: number }> = []) =>
  Response.json({
    totalEntries: files.reduce((n, f) => n + f.entries, 0),
    totalBytes: 0,
    maxBytes: 1 << 30,
    ttlDays: 30,
    scopes: [],
    files: files.map((f) => ({ ...f, bytes: 100 * f.entries, lastAccessedAt: 1 })),
    filesTruncated: false,
  });

export function renderReview(ctx: Parameters<typeof DiffHunkOverlay>[0]['ctx']) {
  return render(
    <>
      <DiffToolbarReview ctx={ctx} />
      <DiffHunkOverlay ctx={ctx} />
    </>,
  );
}
