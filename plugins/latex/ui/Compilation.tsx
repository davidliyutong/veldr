import { useLayoutEffect, useRef, useState } from 'react';
import type { ToolReport } from '../shared/contract.ts';
import { t } from '@host/i18n';
import { useWork } from '@host/workOwner';
import { ErrorState, LoadingState } from '@workspace/ui';
import {
  FileOpenerService,
  FileWatchService,
  PdfViewerService,
  useService,
  type FileEditorApi,
  type EditorSnapshot,
  type PdfViewerProps,
} from '@host/services';
import { pathOf, projectFrom, sourceOf, toPreview, toSource, type BuildTarget, type Project } from './build';
import {
  cancelCompilation,
  closeCompilation,
  compileKey,
  invalidateCompileInputs,
  latexVisibility,
  latexWork,
  startCompilation,
  useCompileSession,
  type LatexPreview,
} from './work';

interface Props {
  editor: FileEditorApi;
  snapshot?: EditorSnapshot;
  tools?: ToolReport;
}
type Destination = PdfViewerProps['target'];

function Pdf({ preview, target, onPoint }: { preview: LatexPreview; target: Destination; onPoint: PdfViewerProps['onPoint'] }) {
  const viewer = useService(PdfViewerService);
  if (!viewer) return <LoadingState />;
  return (
    <div className="latex-pdf">
      <viewer.PdfView
        title={t('latex.preview', { main: preview.project.main })}
        blob={preview.blob}
        persist={false}
        version={preview.result.version}
        target={preview.stale ? undefined : target}
        onPoint={preview.stale ? undefined : onPoint}
      />
    </div>
  );
}

export function Compilation({ snapshot, editor, tools }: Props) {
  const opener = useService(FileOpenerService);
  const watch = useService(FileWatchService);
  const key = snapshot ? compileKey(snapshot.machine) : undefined;
  const workState = useWork(latexWork, key, { visibility: latexVisibility });
  const session = useCompileSession(snapshot?.machine);
  const [target, setTarget] = useState<Destination>();
  const jump = useRef(0);
  const [unmapped, setUnmapped] = useState(false);

  const busy = workState?.kind === 'running';
  const preview = session?.preview;
  const attempt = session?.attempt;
  const previous = session?.previous;
  const error =
    workState?.kind === 'failed'
      ? workState.error
      : (session?.notice ?? (workState?.kind === 'cancelled' ? t('latex.cancelled') : undefined));

  // Related editor tabs keep one preview. Changing a source invalidates
  // both directions even if the editor later undoes the change. Hiding the
  // sidebar does not cancel or close the preview.
  useLayoutEffect(() => {
    if (!snapshot || !previous) return;
    const file = sourceOf(previous, snapshot);
    if (!file) {
      if (!busy) closeCompilation(snapshot.machine);
      return;
    }
    if (previous.files.get(file) !== snapshot.text) {
      invalidateCompileInputs(snapshot.machine);
      setTarget(undefined);
    }
  }, [snapshot, previous, busy]);

  const start = (s: EditorSnapshot, project: BuildTarget | undefined = projectFrom(s, editor)) => {
    setTarget(undefined);
    setUnmapped(false);
    void startCompilation(s, editor, watch, tools, project);
  };

  if (!snapshot) return null;
  const file = preview && sourceOf(preview.project, snapshot);
  const member = previous && sourceOf(previous, snapshot);
  const parent = previous && member && member !== previous.main && editor.currentVersion(snapshot, previous.scope) ? previous : undefined;
  const navigable = (project: Project) =>
    !!session?.watchSignal &&
    !session.watchSignal.aborted &&
    session.watchProject === project &&
    editor.currentVersion(snapshot) &&
    sourceOf(project, snapshot) !== undefined;
  const reveal = (project: Project, name: string, line: number) => {
    if (!project.files.has(name) || !navigable(project)) return;
    if (sourceOf(project, snapshot) === name) editor.reveal(snapshot, line);
    else
      void opener?.openEditor(snapshot.machine, pathOf(project, name), {
        line,
      });
  };
  const diagnostic = attempt?.result.error;
  const line = snapshot.text.slice(0, snapshot.start).split('\n').length;
  return (
    <>
      {busy ? (
        <>
          <LoadingState>{t('latex.building')}</LoadingState>
          <button
            className="btn sm"
            onClick={() => {
              cancelCompilation(snapshot.machine);
              setTarget(undefined);
              setUnmapped(false);
            }}
          >
            {t('latex.cancel')}
          </button>
        </>
      ) : (
        tools &&
        !snapshot.readOnly && (
          <>
            {parent && (
              <button className="btn sm" onClick={() => start(snapshot, parent)}>
                {t('latex.compileMain', { main: parent.main })}
              </button>
            )}
            <button className="btn sm" onClick={() => start(snapshot)}>
              {t(parent ? 'latex.compileCurrent' : 'latex.compile')}
            </button>
          </>
        )
      )}
      {error && <ErrorState>{error}</ErrorState>}
      {attempt && diagnostic && sourceOf(attempt.project, snapshot) && (
        <button className="btn sm" onClick={() => reveal(attempt.project, diagnostic.file, diagnostic.line)}>
          {t('latex.diagnostic', diagnostic)}
        </button>
      )}
      {preview && file && (
        <>
          {preview.stale ? (
            <div role="status">{t('latex.outdated')}</div>
          ) : (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (!navigable(preview.project)) return;
                const hit = toPreview(preview.result.locations, file, snapshot);
                setUnmapped(!hit);
                setTarget(
                  hit
                    ? {
                        ...hit,
                        version: preview.result.version,
                        request: ++jump.current,
                        highlightMs: 2500,
                      }
                    : undefined,
                );
              }}
            >
              {t('latex.jump', { line })}
            </button>
          )}
          {unmapped && <div role="status">{t('latex.noLocation')}</div>}
          <Pdf
            preview={preview}
            target={target}
            onPoint={(point) => {
              if (point.version !== preview.result.version || preview.stale || !navigable(preview.project)) return;
              const hit = toSource(preview.result.locations, point);
              setUnmapped(!hit);
              setTarget(undefined);
              if (hit) reveal(preview.project, hit.file, hit.line);
            }}
          />
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              closeCompilation(snapshot.machine);
              setTarget(undefined);
              setUnmapped(false);
            }}
          >
            {t('latex.close')}
          </button>
        </>
      )}
      {attempt?.result.log && sourceOf(attempt.project, snapshot) && (
        <details>
          <summary>{t('latex.log')}</summary>
          <pre className="latex-log">{attempt.result.log}</pre>
        </details>
      )}
    </>
  );
}
