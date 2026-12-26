// Two files of one machine compared ({view: {plugin: 'files', kind:
// 'compare', left, right}}, compare.ts): read only, in Monaco's diff
// editor, shown as the Git plugin's diffs are (its settings git.diffInline,
// git.diffCollapseUnchanged and git.diffWordWrap, read here by name since
// no plugin imports another). A file that cannot be compared as text says
// so instead. Its title is the two files' names (view.ts compareTitle), so
// nothing under the header says them again; Swap trades the sides, Reload
// reads both files again, both in the pane's header.

import { ArrowLeftRight, RotateCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '@host/i18n';
import { baseName } from '@host/paths';
import { useSettings } from '@host/settings';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import { EmptyState, ErrorState, LoadingState, PaneHeaderActions, type ActionBarItem } from '@workspace/ui';
import type { PaneViewProps } from '@host/contributions';
import { createDiffEditor, setLanguage, type DiffEditor, type Monaco } from '@host/editor';
import { monacoFindKey, useMonacoFind } from '@host/editorFind';
import { loadText, type Loaded } from './editor/model';
import './files.css';

type Shown = { kind: 'loading' } | { kind: 'shown' } | { kind: 'note'; text: string } | { kind: 'error'; message: string };

/** Why a file cannot be compared as text, if it cannot. */
function noteOf(r: Loaded, path: string): Shown | undefined {
  const name = baseName(path);
  if (r.kind === 'text') return undefined;
  if (r.kind === 'missing') return { kind: 'note', text: t('files.compare.missing', { name }) };
  if (r.kind === 'error') return { kind: 'error', message: r.message };
  return { kind: 'note', text: t('files.compare.notText', { name }) };
}

/** How the diff shows: the Git plugin's choices, its defaults without them. */
function useDiffOptions() {
  const inline = useSettings((s) => s.values['git.diffInline']?.value === true);
  const fold = useSettings((s) => s.values['git.diffCollapseUnchanged']?.value !== false);
  const wrap = useSettings((s) => s.values['git.diffWordWrap']?.value === true);
  return { renderSideBySide: !inline, hideUnchangedRegions: { enabled: fold }, diffWordWrap: (wrap ? 'on' : 'off') as 'on' | 'off' };
}

export function ComparePane({ m, pane, view, focused, shown: paneShown = true }: PaneViewProps) {
  const left = String(view.left ?? '');
  const right = String(view.right ?? '');
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<DiffEditor | undefined>(undefined);
  const monacoRef = useRef<Monaco | undefined>(undefined);
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  const [reloads, setReloads] = useState(0);
  const options = useDiffOptions();
  const optionsRef = useRef(options);
  useLayoutEffect(() => {
    optionsRef.current = options;
  }, [options]);

  const wasShownRef = useRef(paneShown);
  useLayoutEffect(() => {
    const becameShown = paneShown && !wasShownRef.current;
    wasShownRef.current = paneShown;
    if (becameShown) editor.current?.layout();
  }, [paneShown]);

  useEffect(
    () => editor.current?.updateOptions(options),
    [options.renderSideBySide, options.hideUnchangedRegions.enabled, options.diffWordWrap],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const ac = new AbortController();
    let made: DiffEditor | undefined;
    const models: Array<{ dispose(): void }> = [];
    setShown({ kind: 'loading' });
    (async () => {
      let a: Loaded, b: Loaded;
      try {
        [a, b] = await Promise.all([loadText(m, left, ac.signal), loadText(m, right, ac.signal)]);
      } catch (e) {
        if (!ac.signal.aborted) setShown({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
        return;
      }
      if (ac.signal.aborted) return;
      const note = noteOf(a, left) ?? noteOf(b, right);
      if (note) return setShown(note);
      const el = host.current;
      if (!el || a.kind !== 'text' || b.kind !== 'text') return;
      const { monaco, editor: ed } = await createDiffEditor(el, { readOnly: true, originalEditable: false, ...optionsRef.current });
      if (ac.signal.aborted) return ed.dispose();
      made = ed;
      // Models of their own scheme: never the editors' (file://), whose
      // undo histories they would share. Without an authority component,
      // Monaco refuses paths starting with "//", so normalize leading slashes.
      const model = (side: 'l' | 'r', path: string, text: string) => {
        const uri = monaco.Uri.from({
          scheme: `files-compare-${side}`,
          path: '/' + path.replace(/^\/+/, ''),
          query: `m=${m}&pane=${pane}`,
        });
        monaco.editor.getModel(uri)?.dispose();
        const x = monaco.editor.createModel(text, undefined, uri);
        setLanguage(monaco, x, path);
        models.push(x);
        return x;
      };
      ed.setModel({ original: model('l', left, a.text), modified: model('r', right, b.text) });
      editor.current = ed;
      monacoRef.current = monaco;
      setShown({ kind: 'shown' });
    })();
    return () => {
      ac.abort();
      if (made && editor.current === made) editor.current = undefined;
      made?.dispose();
      for (const x of models) x.dispose();
    };
  }, [m, pane, left, right, reloads]);

  // Find in either side (the app's find bar, not Monaco's).
  const find = useMonacoFind({
    id: monacoFindKey(m, pane),
    container: host,
    source: () => {
      const ed = editor.current;
      return ed && monacoRef.current ? { monaco: monacoRef.current, editors: [ed.getModifiedEditor(), ed.getOriginalEditor()] } : undefined;
    },
    active: shown.kind === 'shown' && paneShown,
  });

  const swap = () => terms.mutate(m, (l) => L.setViewFields(l, pane, { left: right, right: left }));
  // Swap and Reload stay as long as the pane's own buttons do.
  const actions: ActionBarItem[] = [
    { id: 'files.compare.swap', kind: 'text', label: t('files.compare.swap'), icon: ArrowLeftRight, priority: 45, onPress: swap },
    { id: 'files.compare.reload', label: t('files.compare.reload'), icon: RotateCw, priority: 40, onPress: () => setReloads((n) => n + 1) },
  ];
  return (
    <div className="files-editor" data-autofocus tabIndex={-1} onMouseDown={() => !focused && terms.navigate(m, { pane })}>
      <PaneHeaderActions config={{ actions }} label={t('pane.actions')} />
      {shown.kind === 'loading' && (
        <div className="files-editor-note" data-note="loading">
          <LoadingState>{t('files.loading')}</LoadingState>
        </div>
      )}
      {shown.kind === 'note' && (
        <div className="files-editor-note" data-note="note">
          <EmptyState>{shown.text}</EmptyState>
        </div>
      )}
      {shown.kind === 'error' && (
        <div className="files-editor-note" data-note="error">
          <ErrorState onRetry={() => setReloads((n) => n + 1)}>{shown.message}</ErrorState>
        </div>
      )}
      <div className="files-editor-body" hidden={shown.kind !== 'shown' && shown.kind !== 'loading'}>
        <div ref={host} className="files-editor-host" />
      </div>
      {find}
    </div>
  );
}
