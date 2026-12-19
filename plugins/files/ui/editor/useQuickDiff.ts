import { useWindow } from '@workspace/ui/window';
// Quick diff decorations for the file explorer's Monaco editor pane:
// gutter bars and overview ruler marks where the current buffer differs
// from version control's original text.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useDecorationVersion } from '../decorations';
import { lineChanges, quickDiff, type LineChange } from '../quickDiff';
import type { EditorInstance } from './model';

/** How long after a keystroke the quick diff is computed again. */
const DIFF_DELAY_MS = 250;

/** The editor's quick diff: bars in the gutter and the overview ruler
 * where the text (unsaved changes included) differs from version
 * control's, as VS Code shows them; the number of changed places. */
export function useQuickDiff(
  m: string,
  path: string,
  ed: RefObject<EditorInstance | undefined>,
  ready: boolean,
  editorTick: number,
): number {
  const window = useWindow();
  const document = window?.document;

  const version = useDecorationVersion((s) => s.v);
  const original = useRef<string | undefined>(undefined);
  const [changes, setChanges] = useState<LineChange[]>([]);
  const timer = useRef<number | undefined>(undefined);

  const compute = useCallback(() => {
    const text = ed.current?.editor.getValue();
    setChanges(original.current === undefined || text === undefined ? [] : lineChanges(original.current, text));
  }, [ed]);

  // Registration changes also advance the decoration version. Follow the
  // provider itself so a general refresh never churns repository leases.
  const provider = quickDiff();
  useEffect(() => provider?.follow(m, path), [provider, m, path]);
  useEffect(() => {
    if (!ready || !ed.current) return;
    let cancelled = false;
    original.current = undefined;
    const p = provider?.original(m, path) ?? Promise.resolve(undefined);
    p.catch(() => undefined).then((text) => {
      if (cancelled || provider !== quickDiff()) return;
      original.current = text;
      compute();
    });
    return () => {
      cancelled = true;
    };
  }, [provider, m, path, ready, editorTick, version, compute, ed]);

  // Again after edits, once typing pauses.
  useEffect(() => {
    const e = ed.current?.editor;
    if (!ready || !e) return;
    const sub = e.onDidChangeModelContent(() => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(compute, DIFF_DELAY_MS);
    });
    return () => {
      sub.dispose();
      window.clearTimeout(timer.current);
    };
  }, [ready, editorTick, ed, compute]);

  // The decorations.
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
  }, [changes, ready, editorTick, ed]);

  return changes.length;
}
