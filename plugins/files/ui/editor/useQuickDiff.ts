import { useWindow } from '@workspace/ui/window';
// Quick diff decorations for the file explorer's Monaco editor pane:
// gutter bars and overview ruler marks where the current buffer differs
// from version control's original text.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useWhenShown } from '@workspace/ui/PanelHeader';
import { useDecorationVersion } from '../decorations';
import { lineChanges, quickDiff, type LineChange } from '../quickDiff';
import type { EditorInstance } from './model';

/** How long after a keystroke the quick diff is computed again. */
const DIFF_DELAY_MS = 250;

const decorationVersionStore = useDecorationVersion;

/** The editor's quick diff: bars in the gutter and the overview ruler
 * where the text (unsaved changes included) differs from version
 * control's, as VS Code shows them; the number of changed places.
 * While `!shown`, releases `provider.follow` and Monaco listeners while
 * keeping existing decorations intact, revalidating `provider.original`
 * once on `shown: false -> true` (recomputing only if original text or
 * buffer changed) so index-only git changes while hidden are never missed. */
export function useQuickDiff(
  m: string,
  path: string,
  ed: RefObject<EditorInstance | undefined>,
  ready: boolean,
  editorTick: number,
  shown = true,
): number {
  const window = useWindow();
  const document = window?.document;

  const version = useWhenShown(decorationVersionStore, (s) => s.v, shown);
  const original = useRef<string | undefined>(undefined);
  const [changes, setChanges] = useState<LineChange[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const loadedRef = useRef<
    { provider: ReturnType<typeof quickDiff>; m: string; path: string; editorTick: number; version: number } | undefined
  >(undefined);
  const lastComputeRef = useRef<{ versionId?: number; text?: string } | undefined>(undefined);
  const staleOnShowRef = useRef(false);

  const compute = useCallback(() => {
    const editor = ed.current?.editor;
    const text = editor?.getValue();
    const versionId = editor?.getModel?.()?.getAlternativeVersionId?.();
    lastComputeRef.current = { versionId, text };
    setChanges(original.current === undefined || text === undefined ? [] : lineChanges(original.current, text));
  }, [ed]);

  // Registration changes also advance the decoration version. Follow the
  // provider itself while shown so hidden panes release repository leases.
  const provider = quickDiff();
  useEffect(() => {
    if (!shown) return;
    return provider?.follow(m, path);
  }, [provider, m, path, shown]);

  useEffect(() => {
    if (!shown) {
      if (loadedRef.current) staleOnShowRef.current = true;
      return;
    }
    if (!ready || !ed.current) return;
    const prev = loadedRef.current;
    const sameSource = prev && prev.provider === provider && prev.m === m && prev.path === path && prev.editorTick === editorTick;
    const revalidate = staleOnShowRef.current;
    if (sameSource && prev.version === version && !revalidate) {
      const editor = ed.current.editor;
      const curVer = editor.getModel?.()?.getAlternativeVersionId?.();
      const last = lastComputeRef.current;
      const bufferChanged = !last || (curVer !== undefined ? curVer !== last.versionId : editor.getValue() !== last.text);
      if (bufferChanged) compute();
      return;
    }
    let cancelled = false;
    if (!sameSource) original.current = undefined;
    const p = provider?.original(m, path) ?? Promise.resolve(undefined);
    p.catch(() => undefined).then((text) => {
      if (cancelled || provider !== quickDiff()) return;
      staleOnShowRef.current = false;
      const prevOriginal = original.current;
      loadedRef.current = { provider, m, path, editorTick, version };
      original.current = text;
      const editor = ed.current?.editor;
      const curVer = editor?.getModel?.()?.getAlternativeVersionId?.();
      const last = lastComputeRef.current;
      const bufferChanged = !last || (curVer !== undefined ? curVer !== last.versionId : editor?.getValue() !== last.text);
      if (!sameSource || prevOriginal !== text || bufferChanged) compute();
    });
    return () => {
      cancelled = true;
    };
  }, [provider, m, path, ready, shown, editorTick, version, compute, ed]);

  // Again after edits, once typing pauses (listener detached while hidden).
  useEffect(() => {
    const e = ed.current?.editor;
    if (!ready || !shown || !e) return;
    const sub = e.onDidChangeModelContent(() => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(compute, DIFF_DELAY_MS);
    });
    return () => {
      sub.dispose();
      window.clearTimeout(timer.current);
    };
  }, [ready, shown, editorTick, ed, compute, window]);

  // The decorations: kept intact while hidden to avoid flicker on tab switch.
  useEffect(() => {
    const c = ed.current;
    if (!c || !ready || changes.length === 0) return;
    const style = getComputedStyle(document.documentElement);
    const color = (kind: string) => style.getPropertyValue(`--ds-git-${kind}`).trim() || '#888888';
    const { monaco, editor } = c;
    const lane = monaco.editor.OverviewRulerLane.Left;
    const collection = editor.createDecorationsCollection(
      changes.map((ch) => {
        const kind = ch.kind === 'deleted' ? 'deleted' : ch.kind === 'added' ? 'added' : 'modified';
        const [start, end] = ch.kind === 'deleted' ? [Math.max(ch.after, 1), Math.max(ch.after, 1)] : [ch.start, ch.end];
        return {
          range: new monaco.Range(start, 1, end, 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: `qd-${kind}${ch.kind === 'deleted' && ch.after === 0 ? ' qd-top' : ''}`,
            overviewRuler: { color: color(kind), position: lane },
          },
        };
      }),
    );
    return () => collection.clear();
  }, [changes, ready, editorTick, ed, document]);

  return changes.length;
}
