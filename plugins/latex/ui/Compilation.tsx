import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ToolReport } from '../shared/contract.ts';
import { evidence } from '@host/diagnosticEvidence';
import { captureWrite } from '@host/writeContext';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { ApiError, errorText } from '@host/http';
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
import {
  buildProject,
  InputLimit,
  GraphicsUnavailable,
  DetachedSource,
  type BuildTarget,
  WatchUnavailable,
  pathOf,
  projectFrom,
  sourceOf,
  toPreview,
  toSource,
  type Build,
  type Project,
} from './build';

interface Preview {
  project: Project;
  result: Build;
  blob: Blob;
  stale: boolean;
}

interface Job {
  ctl: ReturnType<typeof evidence.task>;
  source: EditorSnapshot;
  project?: Project;
  pending: boolean;
}

interface Props {
  editor: FileEditorApi;
  snapshot?: EditorSnapshot;
  tools?: ToolReport;
}
type Destination = PdfViewerProps['target'];

function Pdf({ preview, target, onPoint }: { preview: Preview; target: Destination; onPoint: PdfViewerProps['onPoint'] }) {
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
  const [preview, setPreview] = useState<Preview>();
  const [attempt, setAttempt] = useState<{ project: Project; result: Build }>();
  const [target, setTarget] = useState<Destination>();
  const jump = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [unmapped, setUnmapped] = useState(false);
  const traceOwner = useMemo(() => ({}), [snapshot?.machine]);
  const current = useRef<Job | undefined>(undefined);
  const review = useRef<{ ctl: AbortController; source: EditorSnapshot } | undefined>(undefined);
  const [previous, setPrevious] = useState<Project>();
  const alive = useRef(false);
  const close = () => {
    review.current?.ctl.abort();
    review.current = undefined;
    setPrevious(undefined);
    current.current?.ctl.abort('view-closed');
    current.current = undefined;
    setBusy(false);
    setPreview(undefined);
    setAttempt(undefined);
    setTarget(undefined);
    setError(undefined);
    setUnmapped(false);
  };

  // Related editor tabs keep one preview. Changing a source invalidates
  // both directions even if the editor later undoes the change.
  useLayoutEffect(() => {
    if (review.current && !editor.currentVersion(review.current.source)) review.current.ctl.abort();
    const job = current.current;
    // The retained PDF may describe older text. Only the inputs owned
    // by the new job can invalidate it while the compiler is running.
    if (job?.pending) {
      if (snapshot && editor.currentVersion(job.source)) return;
      job.ctl.abort('inputs-changed');
      setBusy(false);
      setError(t('latex.inputsChanged'));
    }
    if (!snapshot) return;
    const project = previous;
    if (!project) return;
    const file = sourceOf(project, snapshot);
    if (!file) {
      close();
      return;
    }
    if (project.files.get(file) !== snapshot.text) {
      job?.ctl.abort('inputs-changed');
      setPreview((p) => (p && !p.stale ? { ...p, stale: true } : p));
      setAttempt(undefined);
      setTarget(undefined);
    }
  }, [snapshot, editor, previous]);
  useLayoutEffect(() => {
    alive.current = true;
    if (current.current?.ctl.signal.aborted) {
      current.current = undefined;
      setBusy(false);
      setAttempt(undefined);
      setTarget(undefined);
      setUnmapped(false);
      setPreview((p) => p && { ...p, stale: true });
    }
    return () => {
      alive.current = false;
      review.current?.ctl.abort();
      review.current = undefined;
      current.current?.ctl.abort('view-closed');
    };
  }, [editor, watch]);

  const start = async (s: EditorSnapshot, project: BuildTarget | undefined = projectFrom(s, editor)) => {
    if (!tools || s.readOnly || busy) return;
    if (!project || !editor.currentVersion(s, project.scope)) {
      setError(t('latex.inputsChanged'));
      return;
    }
    const permitted = captureWrite();
    review.current?.ctl.abort();
    const ticket = { ctl: new AbortController(), source: s };
    review.current = ticket;
    const approved = await confirmDialog(
      {
        title: t('latex.trust'),
        message: t('latex.confirm', { machine: s.machine, main: project.main, root: project.scope.root }),
        confirm: t('latex.compile'),
      },
      ticket.ctl.signal,
    );
    if (review.current !== ticket) return;
    review.current = undefined;
    if (!approved || ticket.ctl.signal.aborted || !alive.current || !permitted() || !editor.currentVersion(s, project.scope)) return;
    current.current?.ctl.abort('replaced');
    const ctl = evidence.task('latex-compile', traceOwner);
    const job: Job = { ctl, source: s, pending: true };
    ctl.stage('inputs');
    current.current = job;
    const stale = () => {
      if (current.current !== job || ctl.signal.aborted) return;
      ctl.abort('inputs-changed');
      setBusy(false);
      setTarget(undefined);
      setUnmapped(false);
      setError(job.pending ? t('latex.inputsChanged') : undefined);
      setAttempt(undefined);
      setPreview((p) => p && { ...p, stale: true });
    };
    setBusy(true);
    setPreview((p) => p && { ...p, stale: true });
    setError(undefined);
    setAttempt(undefined);
    setTarget(undefined);
    setUnmapped(false);
    try {
      const completed = await buildProject(s, editor, watch, ctl.signal, stale, project, {
        graphics: tools.graphics === true,
        onCompile: () => {
          ctl.stage('request');
          return ctl.headers();
        },
      });
      if (ctl.signal.aborted || current.current !== job) return;
      job.project = completed.project;
      setPrevious(completed.project);
      setAttempt(completed);
      if (!completed.result.pdf) {
        ctl.fail('compiler', { execution: completed.result.execution, retainWatches: true });
        setError(t('latex.failed'));
        return;
      }
      ctl.stage('decode');
      const bytes = Uint8Array.from(atob(completed.result.pdf), (c) => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: 'application/pdf' });
      ctl.commit(completed.result.execution);
      setPreview({ ...completed, blob, stale: false });
    } catch (e) {
      if (!ctl.signal.aborted) {
        const reason =
          e instanceof DetachedSource
            ? 'detached'
            : e instanceof InputLimit
              ? 'input-limit'
              : e instanceof WatchUnavailable
                ? 'watch-unavailable'
                : e instanceof GraphicsUnavailable
                  ? 'unavailable'
                  : undefined;
        ctl.fail(reason ?? (e instanceof ApiError ? e.code : 'unknown'));
        setError(
          reason === 'detached'
            ? t('latex.detachedSource')
            : reason === 'input-limit'
              ? t('latex.inputLimit')
              : reason === 'watch-unavailable'
                ? t('latex.watchUnavailable')
                : e instanceof GraphicsUnavailable
                  ? t('latex.graphicsUnavailable')
                  : e instanceof ApiError && e.code === 'unavailable'
                    ? t('latex.noCompiler')
                    : errorText(e),
        );
      }
    } finally {
      job.pending = false;
      if (current.current === job) setBusy(false);
    }
  };

  if (!snapshot) return null;
  const file = preview && sourceOf(preview.project, snapshot);
  const member = previous && sourceOf(previous, snapshot);
  const parent = previous && member && member !== previous.main && editor.currentVersion(snapshot, previous.scope) ? previous : undefined;
  const navigable = (project: Project) => {
    const job = current.current;
    return (
      !!job &&
      !job.ctl.signal.aborted &&
      job.project === project &&
      editor.currentVersion(snapshot) &&
      sourceOf(project, snapshot) !== undefined
    );
  };
  const reveal = (project: Project, name: string, line: number) => {
    if (!project.files.has(name) || !navigable(project)) return;
    if (sourceOf(project, snapshot) === name) editor.reveal(snapshot, line);
    else void opener?.openEditor(snapshot.machine, pathOf(project, name), { line });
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
              current.current?.ctl.abort('user');
              setBusy(false);
              setError(t('latex.cancelled'));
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
              <button className="btn sm" onClick={() => void start(snapshot, parent)}>
                {t('latex.compileMain', { main: parent.main })}
              </button>
            )}
            <button className="btn sm" onClick={() => void start(snapshot)}>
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
                setTarget(hit ? { ...hit, version: preview.result.version, request: ++jump.current, highlightMs: 2500 } : undefined);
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
          <button type="button" className="btn sm" onClick={close}>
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
