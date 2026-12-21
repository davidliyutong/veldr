import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '@host/access';
import { t } from '@host/i18n';
import { answer, errorText, request } from '@host/http';
import { findMath } from '@workspace/terminal/math';
import { renderMath } from '@workspace/terminal/mathRender';
import { EmptyState, ErrorState, LoadingState } from '@workspace/ui';
import { FileEditorService, useService, type EditorSnapshot, type FileEditorApi } from '@host/services';
import type { ToolReport } from '../shared/contract.ts';
import { Reference } from './Reference';
import { Compilation } from './Compilation';
import { Bibliography } from './Bibliography';
import { MAX_SOURCE, outline } from './model';
import './latex.css';

export default function LatexPanel() {
  const editor = useService(FileEditorService);
  const user = useAccess((s) => s.user);
  const [snapshot, setSnapshot] = useState<EditorSnapshot>();
  const [checked, setChecked] = useState<{ key: string; report: ToolReport }>();
  useLayoutEffect(() => {
    const update = () => setSnapshot(editor?.current());
    update();
    return editor?.subscribe(update);
  }, [editor, user]);
  const active = snapshot && /[.](tex|bib)$/i.test(snapshot.path) ? snapshot : undefined;
  const tex = active && /\.tex$/i.test(active.path) && active.text.length <= MAX_SOURCE ? active : undefined;
  const key = JSON.stringify([snapshot?.machine, user]);
  if (!editor) return <EmptyState>{t('latex.empty')}</EmptyState>;
  return (
    <div className="latex-panel">
      {!active ? (
        <EmptyState>{t('latex.empty')}</EmptyState>
      ) : (
        <>
          <strong>{t('latex.target', { machine: active.machine, path: active.path })}</strong>
          <div className="muted">{t('latex.local')}</div>
          <Tools key={key} machine={active.machine} checked={(report) => setChecked(report?.compiler ? { key, report } : undefined)} />
        </>
      )}
      <Compilation key={user} snapshot={tex} editor={editor} tools={checked?.key === key ? checked.report : undefined} />
      {active &&
        (active.text.length > MAX_SOURCE ? (
          <EmptyState>{t('latex.large')}</EmptyState>
        ) : (
          <Document key={JSON.stringify([active.machine, active.path, active.pane, user])} editor={editor} snapshot={active} />
        ))}
    </div>
  );
}

function Tools({ machine, checked }: { machine: string; checked: (report?: ToolReport) => void }) {
  const [result, setResult] = useState<string[] | string | null>();
  const controller = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => controller.current?.abort(), []);
  const check = async () => {
    controller.current?.abort();
    const ctl = new AbortController();
    controller.current = ctl;
    setResult(null);
    checked();
    try {
      const r = await request('/api/m/' + encodeURIComponent(machine) + '/p/latex/tools', { signal: ctl.signal });
      const report = await answer<ToolReport>(r);
      if (!ctl.signal.aborted) {
        checked(report);
        setResult(report.compiler ? report.available : t('latex.noCompiler'));
      }
    } catch (e) {
      if (!ctl.signal.aborted) setResult(errorText(e));
    }
  };
  return (
    <>
      <button className="btn sm" disabled={result === null} onClick={check}>
        {t('latex.check')}
      </button>
      {result === null ? (
        <LoadingState />
      ) : typeof result === 'string' ? (
        <ErrorState>{result}</ErrorState>
      ) : (
        result && <div role="status">{result.length ? t('latex.toolList', { tools: result.join(', ') }) : t('latex.missing')}</div>
      )}
    </>
  );
}

function expression({ text, start, end }: EditorSnapshot) {
  if (end - start > 4000) return '';
  const selection = text.slice(start, end).trim();
  if (selection) return findMath(selection).find((m) => m.start === 0 && m.end === selection.length)?.tex ?? selection;
  const from = Math.max(start - 2000, text.lastIndexOf('\n', start - 1) + 1, 0);
  const nl = text.indexOf('\n', start);
  const formulas = findMath(text.slice(from, Math.min(start + 2000, nl < 0 ? text.length : nl)));
  return (formulas.find((m) => m.start <= start - from && m.end >= start - from) ?? formulas[0])?.tex ?? '';
}

function Formula({ tex }: { tex: string }) {
  const [html, setHtml] = useState<string | null>();
  useEffect(() => {
    if (!tex) return;
    let alive = true;
    void renderMath(tex, true).then((result) => {
      if (alive) setHtml(result);
    });
    return () => {
      alive = false;
    };
  }, [tex]);
  if (!tex) return <div className="muted">{t('latex.select')}</div>;
  if (html === undefined) return <LoadingState />;
  return html ? <div className="latex-formula" dangerouslySetInnerHTML={{ __html: html }} /> : <div>{t('latex.unavailable')}</div>;
}

type DocProps = { editor: FileEditorApi; snapshot: EditorSnapshot };

export function Document({ editor, snapshot }: DocProps) {
  const { text, path } = snapshot;
  const bib = /\.bib$/i.test(path);
  const { notes, bibliographies } = useMemo(() => outline(text, bib), [text, bib]);
  const [stale, setStale] = useState(false);
  const tex = bib ? '' : expression(snapshot);
  return (
    <>
      {!bib && <Formula key={tex} tex={tex} />}
      {bibliographies.length > 0 && (
        <Bibliography key={JSON.stringify(bibliographies)} names={bibliographies} editor={editor} snapshot={snapshot} />
      )}
      {bib && !snapshot.readOnly && <Reference key={snapshot.version} snapshot={snapshot} editor={editor} />}
      <strong>{t('latex.outline')}</strong>
      {stale && <ErrorState>{t('latex.stale')}</ErrorState>}
      {!notes.length && <div className="muted">{t('latex.noNotes')}</div>}
      {notes.slice(0, 100).map(({ line, kind, name }, i) => (
        <button key={i} className="btn sm" onClick={() => setStale(!editor.reveal(snapshot, line))}>
          {t(`latex.${kind}`, { line, name })}
        </button>
      ))}
      {notes.length > 100 && <div>{t('latex.short', { count: 100 })}</div>}
    </>
  );
}
