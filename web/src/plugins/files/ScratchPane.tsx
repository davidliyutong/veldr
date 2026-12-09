// A scratchpad's pane (scratch.ts): quick notes in Monaco, Markdown, kept in
// this browser as they are typed; Save (⌘S/Ctrl+S, or its button) asks where
// on the machine and turns the pane into that file's editor.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Save, WrapText } from 'lucide-react';
import type { PaneViewProps } from '../api';
import { APP_SLUG } from '../../brand';
import { t } from '../../i18n';
import { isMac, keyLabel } from '../../keys';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../term/layout';
import { createEditor, type CodeEditor, type Monaco } from '../monaco';
import { saveHandlers } from '../saveKey';
import { keepScratch, saveScratch, scratchText } from './scratch';
import { SCRATCH_KIND } from './view';
import { CursorStatus } from './CursorStatus';
import './files.css';

/** How long typing pauses before the text is kept. */
const KEEP_MS = 300;

/** Whether the pane is still the scratchpad in its machine's layout (not
 * closed, not saved into an editor). */
function stillScratch(m: string, pane: string): boolean {
  const layout = terms.layout(m);
  const leaf = layout && L.findLeaf(layout, pane);
  return !!leaf && L.isPluginLeaf(leaf) && leaf.view.kind === SCRATCH_KIND;
}

export function ScratchPane({ m, pane, view, focused, shown = true }: PaneViewProps) {
  const id = view.id;
  const host = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const ed = useRef<{ editor: CodeEditor; monaco: Monaco }>(undefined);
  const [wrap, setWrap] = useState(true);
  /** Bumped when Monaco attaches (the cursor status follows it). */
  const [editorTick, setEditorTick] = useState(0);
  const [empty, setEmpty] = useState(() => !scratchText(m, id));
  const viewOnly = useStore((s) => s.viewOnly);
  const focusedRef = useRef(focused && shown);
  focusedRef.current = focused && shown;

  // Saving takes what is typed now, not what was kept last.
  const flush = useRef<() => void>(() => {});
  const saveKeys = useMemo(
    () =>
      saveHandlers(() => {
        flush.current();
        return saveScratch(m, id);
      }),
    [m, id],
  );

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let created: { editor: CodeEditor; monaco: Monaco } | undefined;
    const subs: Array<{ dispose(): void }> = [];
    void (async () => {
      const el = host.current;
      if (!el) return;
      created = await createEditor(el, { wordWrap: 'on', readOnly: useStore.getState().viewOnly }, 'scratch');
      if (cancelled) {
        created.editor.dispose();
        return;
      }
      const { monaco, editor } = created;
      const model = monaco.editor.createModel(scratchText(m, id), 'markdown');
      editor.setModel(model);
      ed.current = created;
      setEditorTick((n) => n + 1);
      const keep = () => {
        clearTimeout(timer);
        timer = undefined;
        if (stillScratch(m, pane)) keepScratch(m, id, model.getValue());
      };
      flush.current = keep;
      subs.push(
        model.onDidChangeContent(() => {
          setEmpty(!model.getValueLength());
          clearTimeout(timer);
          timer = setTimeout(keep, KEEP_MS);
        }),
        editor.onKeyDown((e) => saveKeys.editor(e, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS)),
      );
      // Alt+Z turns word wrap on and off, as in the file's editor.
      const wrapAction =
        monaco.KeyMod?.Alt && monaco.KeyCode?.KeyZ
          ? editor.addAction?.({
              id: `${APP_SLUG}.scratch.toggleWordWrap`,
              label: t('files.wordWrap'),
              keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
              run: () => setWrap((w) => !w),
            })
          : undefined;
      if (wrapAction) subs.push(wrapAction);
      if (focusedRef.current) editor.focus();
    })();
    return () => {
      cancelled = true;
      // What was typed last is kept, unless the pane went (closed, saved).
      if (timer !== undefined) flush.current();
      flush.current = () => {};
      for (const s of subs) s.dispose();
      const model = created?.editor.getModel();
      created?.editor.dispose();
      model?.dispose();
      ed.current = undefined;
    };
  }, [m, pane, id, saveKeys]);

  useEffect(() => {
    if (focused && shown) ed.current?.editor.focus();
  }, [focused, shown]);
  useEffect(() => ed.current?.editor.updateOptions({ wordWrap: wrap ? 'on' : 'off' }), [wrap]);
  useEffect(() => ed.current?.editor.updateOptions({ readOnly: viewOnly }), [viewOnly]);

  const save = () => {
    flush.current();
    void saveScratch(m, id);
  };
  return (
    <div
      ref={root}
      className="files-editor scratch-pane"
      data-autofocus
      tabIndex={-1}
      onMouseDown={() => !focused && terms.mutate(m, (l) => L.focusPane(l, pane))}
      onFocus={(e) => {
        if (e.target === e.currentTarget) ed.current?.editor.focus();
      }}
      onKeyDown={saveKeys.root}
    >
      <div className="files-editor-bar">
        <span className="muted small ellipsis scratch-note">{t('files.scratch.note')}</span>
        <span className="spacer" />
        <button
          type="button"
          className={`icon ${wrap ? 'on' : ''}`}
          title={`${t('files.wordWrap')} (${keyLabel('alt+z')})`}
          aria-label={t('files.wordWrap')}
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          <WrapText />
        </button>
        {!viewOnly && (
          <button
            type="button"
            className="icon"
            disabled={empty}
            title={`${t('files.scratch.save')} (${keyLabel(isMac ? 'cmd+s' : 'ctrl+s')})`}
            aria-label={t('files.scratch.save')}
            onClick={save}
          >
            <Save />
          </button>
        )}
      </div>
      <div className="files-editor-body">
        <div ref={host} className="files-editor-host" />
      </div>
      <CursorStatus ed={ed} active tick={editorTick} />
    </div>
  );
}
