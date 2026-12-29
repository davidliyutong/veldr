// @state latex-work | Machine and LaTeX task key | explicit cancel, source edit, plugin disable, machine loss or access change | retain compilation previews, logs, tool reports, bibliographies and reference lookups across sidebar hides | retire on plugin disable, machine loss or access change | LaTeX plugin endpoints and active editor watches
// @state-input window-access | Identity changes retire active compilations, lookups and retained previews
// @state-input machine-list | Machine removal or replacement retires only that machine's LaTeX work
// @state-input plugin-activation | Disabling or unloading the plugin retires active work and watches
import { useSyncExternalStore } from 'react';
import { confirmDialog } from '@workspace/ui/dialogState';
import { evidence } from '@host/diagnosticEvidence';
import { readFileHead } from '@host/files';
import { ApiError, answer, errorText, jsonInit, request } from '@host/http';
import { t } from '@host/i18n';
import { pluginHost, subscribeSuspendedPlugins } from '@host/lifecycle';
import { allPlugins, onHubActivation, pluginOn, usePluginList } from '@host/registry';
import { useSettings } from '@host/settings';
import type { EditorSnapshot, FileEditorApi, FileWatchApi } from '@host/services';
import { captureMachine } from '@host/writeContext';
import {
  bridgeTaskProgress,
  confirmWork,
  createWorkVisibility,
  machineOfWorkKey,
  toastUnhandledErrors,
  workKey,
  workOwner,
} from '@host/workOwner';
import type { ToolReport } from '../shared/contract.ts';
import {
  buildProject,
  DetachedSource,
  GraphicsUnavailable,
  InputLimit,
  projectFrom,
  sourceOf,
  WatchUnavailable,
  type Build,
  type BuildTarget,
  type Project,
} from './build';
import { citationIndex, MAX_SOURCE } from './model';
import { projectText } from './projectInput';

export interface RecordData {
  purpose: 'doi' | 'arxiv';
  id: string;
  title: string;
  authors: string[];
  year?: string;
}

export interface LatexPreview {
  readonly project: Project;
  readonly result: Build;
  readonly blob: Blob;
  readonly stale: boolean;
}

export interface LatexCompileSession {
  readonly preview?: LatexPreview;
  readonly attempt?: { readonly project: Project; readonly result: Build };
  readonly previous?: Project;
  readonly notice?: string;
  readonly watchSignal?: AbortSignal;
  readonly watchProject?: Project;
}

export interface ReferenceResult {
  readonly kind: 'reference';
  readonly source: EditorSnapshot;
  readonly identifier: string;
  readonly key: string;
  readonly record: RecordData;
}

export interface BibliographyResult {
  readonly kind: 'bib';
  readonly source: EditorSnapshot;
  readonly editor: FileEditorApi;
  readonly entries: ReturnType<typeof citationIndex>;
  readonly watchCtl: AbortController;
}

export type LatexWorkValue =
  | { readonly kind: 'tools'; readonly report: ToolReport }
  | { readonly kind: 'compile'; readonly main: string }
  | ReferenceResult
  | BibliographyResult;

class LatexWorkError extends Error {
  readonly localized: string;
  constructor(localized: string) {
    super(localized);
    this.localized = localized;
  }
}

export const toolsKey = (machine: string) => workKey(machine, 'tools');
export const compileKey = (machine: string) => workKey(machine, 'compile');
export const referenceKey = (machine: string) => workKey(machine, 'reference');
export const bibKey = (machine: string, pane: string, path: string, namesKey: string) => workKey(machine, 'bib', pane, path, namesKey);

function compileMachineOf(key: string): string | undefined {
  const parts = key.split('\0');
  return parts.length === 2 && parts[1] === 'compile' && parts[0] ? parts[0] : undefined;
}

export const latexWork = workOwner<string, LatexWorkValue, string>({
  machineOf: machineOfWorkKey,
  formatError: (error) => (error instanceof LatexWorkError ? error.localized : errorText(error)),
});
export const latexVisibility = createWorkVisibility<string>();

type EvidenceTask = ReturnType<typeof evidence.task>;
type CancelReason = 'user' | 'inputs-changed' | 'view-closed' | 'replaced';

const traceOwners = new Map<string, object>();
const compileSessions = new Map<string, LatexCompileSession>();
const compileListeners = new Set<() => void>();
const compileCtls = new Map<string, EvidenceTask>();
const pendingMain = new Map<string, string>();
const cancelReasons = new Map<string, CancelReason>();

const referenceSources = new Map<string, { readonly source: EditorSnapshot; readonly editor: FileEditorApi }>();
const bibWatchCtls = new Map<string, AbortController>();
const bibStaleNotices = new Map<string, string>();
const bibListeners = new Set<() => void>();

function traceOwnerOf(machine: string): object {
  let owner = traceOwners.get(machine);
  if (!owner) {
    owner = {};
    traceOwners.set(machine, owner);
  }
  return owner;
}

function notifyCompile() {
  for (const fn of [...compileListeners]) if (compileListeners.has(fn)) fn();
}

function subscribeCompile(fn: () => void) {
  compileListeners.add(fn);
  return () => {
    compileListeners.delete(fn);
  };
}

function patchCompileSession(machine: string, fn: (cur: LatexCompileSession | undefined) => LatexCompileSession | undefined) {
  const next = fn(compileSessions.get(machine));
  if (next) compileSessions.set(machine, next);
  else compileSessions.delete(machine);
  notifyCompile();
}

export function useCompileSession(machine: string | undefined): LatexCompileSession | undefined {
  return useSyncExternalStore(subscribeCompile, () => (machine ? compileSessions.get(machine) : undefined));
}

function notifyBib() {
  for (const fn of [...bibListeners]) if (bibListeners.has(fn)) fn();
}

function subscribeBib(fn: () => void) {
  bibListeners.add(fn);
  return () => {
    bibListeners.delete(fn);
  };
}

export function useBibStaleNotice(key: string | undefined): string | undefined {
  return useSyncExternalStore(subscribeBib, () => (key ? bibStaleNotices.get(key) : undefined));
}

function cleanupKeyResources(key: string, reason: 'dismiss' | 'evict' | 'authority') {
  const ctl = bibWatchCtls.get(key);
  if (ctl) {
    bibWatchCtls.delete(key);
    if (!ctl.signal.aborted) ctl.abort();
  }
  if (reason !== 'dismiss') {
    if (bibStaleNotices.delete(key)) notifyBib();
  }
  const machine = compileMachineOf(key);
  if (machine && reason !== 'dismiss') {
    pendingMain.delete(key);
    const active = compileCtls.get(machine);
    if (active) {
      compileCtls.delete(machine);
      if (!active.signal.aborted) active.abort('view-closed');
    }
    if (compileSessions.delete(machine)) notifyCompile();
  }
  if (key.endsWith('\0reference')) referenceSources.delete(key);
}

latexWork.onEvent((event) => {
  if (event.type === 'removed') {
    cleanupKeyResources(event.key, event.reason);
  } else if (event.type === 'settled') {
    pendingMain.delete(event.key);
  }
});

toastUnhandledErrors(latexWork, latexVisibility);

bridgeTaskProgress(latexWork, latexVisibility, (key) => {
  const machine = compileMachineOf(key);
  if (!machine) return undefined;
  const main = pendingMain.get(key);
  return {
    id: 'latex:' + key,
    title: t('latex.compile'),
    ...(main ? { detail: main } : {}),
    unit: 'items',
    cancel: { label: t('latex.cancel') },
  };
});

function clearAllSideState() {
  for (const ctl of compileCtls.values()) if (!ctl.signal.aborted) ctl.abort('view-closed');
  compileCtls.clear();
  pendingMain.clear();
  cancelReasons.clear();
  referenceSources.clear();
  for (const ctl of bibWatchCtls.values()) if (!ctl.signal.aborted) ctl.abort();
  bibWatchCtls.clear();
  if (compileSessions.size) {
    compileSessions.clear();
    notifyCompile();
  }
  if (bibStaleNotices.size) {
    bibStaleNotices.clear();
    notifyBib();
  }
}

function bindLiveLatexWork() {
  const ac = new AbortController();
  latexWork.bind(ac.signal, clearAllSideState);
  return ac;
}

bindLiveLatexWork();

// Retire LaTeX work when the plugin is disabled, suspended, or replaced in the
// host catalog (including per-machine switches). Standalone unit tests that do
// not register 'latex' in the catalog are unaffected.
let seenPluginLifetime = pluginHost.lifetime('latex');
function syncPluginLifetime() {
  const currentLifetime = pluginHost.lifetime('latex');
  const plugin = allPlugins().find((p) => p.id === 'latex');
  if (seenPluginLifetime && currentLifetime !== seenPluginLifetime) {
    latexWork.retire();
    clearAllSideState();
  }
  seenPluginLifetime = currentLifetime;
  if (!plugin) return;
  const values = useSettings.getState().values;
  if (!pluginOn(plugin, values)) {
    latexWork.retire();
    clearAllSideState();
    return;
  }
  const retired = latexWork.retire((key) => {
    const machine = machineOfWorkKey(key);
    return !!machine && !pluginOn(plugin, values, machine);
  });
  if (retired) {
    for (const machine of [...compileSessions.keys()]) {
      if (!pluginOn(plugin, values, machine)) {
        const ctl = compileCtls.get(machine);
        compileCtls.delete(machine);
        if (ctl && !ctl.signal.aborted) ctl.abort('view-closed');
        compileSessions.delete(machine);
        notifyCompile();
      }
    }
  }
}

usePluginList.subscribe(syncPluginLifetime);
useSettings.subscribe((next, prev) => {
  if (next.values !== prev.values) syncPluginLifetime();
});
subscribeSuspendedPlugins(syncPluginLifetime);
onHubActivation('latex', () => {
  latexWork.retire();
  clearAllSideState();
});

export function resetLatexWork(): void {
  latexWork.retire();
  clearAllSideState();
  traceOwners.clear();
  seenPluginLifetime = pluginHost.lifetime('latex');
  bindLiveLatexWork();
}

if (import.meta.env?.MODE === 'test') globalThis.registerRendererReset?.('state', resetLatexWork);

// ---- 1. Tool discovery ----

export function runToolsCheck(machine: string) {
  return latexWork.run(
    toolsKey(machine),
    async ({ signal }) => {
      const response = await request('/api/m/' + encodeURIComponent(machine) + '/p/latex/tools', { signal });
      const report = await answer<ToolReport>(response);
      return { kind: 'tools', report };
    },
    { mode: 'replace', authority: captureMachine(machine) },
  );
}

// ---- 2. Compilation ----

export function cancelCompilation(machine: string): void {
  const key = compileKey(machine);
  cancelReasons.set(key, 'user');
  if (latexWork.cancel(key)) return;
  const ctl = compileCtls.get(machine);
  if (ctl && !ctl.signal.aborted) ctl.abort('user');
}

export function closeCompilation(machine: string): void {
  const key = compileKey(machine);
  cancelReasons.set(key, 'view-closed');
  latexWork.cancel(key);
  latexWork.dismiss(key);
  const ctl = compileCtls.get(machine);
  compileCtls.delete(machine);
  if (ctl && !ctl.signal.aborted) ctl.abort('view-closed');
  patchCompileSession(machine, () => undefined);
}

export function invalidateCompileInputs(machine: string): void {
  const key = compileKey(machine);
  const running = latexWork.isRunning(key);
  if (running) {
    cancelReasons.set(key, 'inputs-changed');
    latexWork.cancel(key);
  }
  const ctl = compileCtls.get(machine);
  if (ctl && !ctl.signal.aborted) ctl.abort('inputs-changed');
  patchCompileSession(machine, (cur) => {
    if (!cur && !running) return cur;
    return {
      ...cur,
      preview: cur?.preview ? { ...cur.preview, stale: true } : undefined,
      attempt: undefined,
      ...(running ? { notice: t('latex.inputsChanged') } : {}),
    };
  });
}

export async function startCompilation(
  snapshot: EditorSnapshot,
  editor: FileEditorApi,
  watch: Pick<FileWatchApi, 'followFile'> | undefined,
  tools: ToolReport | undefined,
  target: BuildTarget | undefined = projectFrom(snapshot, editor),
) {
  const machine = snapshot.machine;
  const key = compileKey(machine);
  if (!tools || snapshot.readOnly || latexWork.isRunning(key)) return undefined;
  if (!target || !editor.currentVersion(snapshot, target.scope)) {
    latexWork.dismiss(key);
    patchCompileSession(machine, (cur) => ({
      ...cur,
      notice: t('latex.inputsChanged'),
    }));
    return undefined;
  }

  const settled = await confirmWork(
    latexWork,
    key,
    async (authSignal) => {
      const askCtl = new AbortController();
      const off = editor.subscribe?.(() => {
        if (!editor.currentVersion(snapshot, target.scope)) askCtl.abort();
      });
      const combined = AbortSignal.any([authSignal, askCtl.signal]);
      try {
        const ok = await confirmDialog(
          {
            title: t('latex.trust'),
            message: t('latex.confirm', {
              machine,
              main: target.main,
              root: target.scope.root,
            }),
            confirm: t('latex.compile'),
          },
          combined,
        );
        if (!ok || combined.aborted || !editor.currentVersion(snapshot, target.scope)) return false;
        pendingMain.set(key, target.main);
        return true;
      } finally {
        off?.();
      }
    },
    async ({ signal }): Promise<LatexWorkValue> => {
      const priorCtl = compileCtls.get(machine);
      if (priorCtl && !priorCtl.signal.aborted) priorCtl.abort('replaced');

      const ctl = evidence.task('latex-compile', traceOwnerOf(machine));
      ctl.stage('inputs');
      compileCtls.set(machine, ctl);

      let pending = true;
      let builtProject: Project | undefined;

      const stale = () => {
        if (compileCtls.get(machine) !== ctl || ctl.signal.aborted) return;
        ctl.abort('inputs-changed');
        if (pending) {
          cancelReasons.set(key, 'inputs-changed');
          patchCompileSession(machine, (cur) => ({
            ...cur,
            preview: cur?.preview ? { ...cur.preview, stale: true } : undefined,
            attempt: undefined,
            notice: t('latex.inputsChanged'),
          }));
          latexWork.cancel(key);
        } else {
          patchCompileSession(machine, (cur) => ({
            ...cur,
            preview: cur?.preview ? { ...cur.preview, stale: true } : undefined,
            attempt: undefined,
          }));
        }
      };

      const offEditor = editor.subscribe?.(() => {
        if (ctl.signal.aborted) return;
        if (pending) {
          if (!editor.currentVersion(snapshot, target.scope)) stale();
          return;
        }
        const cur = editor.current?.();
        if (cur && builtProject) {
          const file = sourceOf(builtProject, cur);
          if (file && builtProject.files.get(file) !== cur.text) stale();
        }
      });
      if (offEditor) ctl.signal.addEventListener('abort', () => offEditor(), { once: true });

      const onWorkAbort = () => {
        const reason = cancelReasons.get(key) ?? (latexWork.get(key)?.kind === 'cancelled' ? 'user' : 'view-closed');
        cancelReasons.delete(key);
        if (!ctl.signal.aborted) ctl.abort(reason);
        if (reason === 'user') {
          patchCompileSession(machine, (cur) => ({ ...cur, notice: t('latex.cancelled') }));
        } else if (reason === 'inputs-changed') {
          patchCompileSession(machine, (cur) => ({ ...cur, notice: t('latex.inputsChanged') }));
        }
      };
      if (signal.aborted) onWorkAbort();
      else signal.addEventListener('abort', onWorkAbort, { once: true });

      patchCompileSession(machine, (cur) => ({
        ...cur,
        preview: cur?.preview ? { ...cur.preview, stale: true } : undefined,
        attempt: undefined,
        notice: undefined,
        watchSignal: ctl.signal,
        watchProject: undefined,
      }));

      try {
        const completed = await buildProject(snapshot, editor, watch, ctl.signal, stale, target, {
          graphics: tools.graphics === true,
          onCompile: () => {
            ctl.stage('request');
            return ctl.headers();
          },
        });
        pending = false;
        signal.removeEventListener('abort', onWorkAbort);
        if (ctl.signal.aborted || compileCtls.get(machine) !== ctl) {
          throw new DOMException('Aborted', 'AbortError');
        }
        builtProject = completed.project;
        if (!completed.result.pdf) {
          ctl.fail('compiler', {
            execution: completed.result.execution,
            retainWatches: true,
          });
          patchCompileSession(machine, (cur) => ({
            ...cur,
            previous: completed.project,
            attempt: completed,
            notice: undefined,
            watchSignal: ctl.signal,
            watchProject: completed.project,
          }));
          throw new LatexWorkError(t('latex.failed'));
        }
        ctl.stage('decode');
        const bytes = Uint8Array.from(atob(completed.result.pdf), (c) => c.charCodeAt(0));
        const blob = new Blob([bytes], { type: 'application/pdf' });
        ctl.commit(completed.result.execution);
        patchCompileSession(machine, (cur) => ({
          ...cur,
          previous: completed.project,
          attempt: completed,
          preview: { ...completed, blob, stale: false },
          notice: undefined,
          watchSignal: ctl.signal,
          watchProject: completed.project,
        }));
        return { kind: 'compile', main: target.main };
      } catch (e) {
        pending = false;
        signal.removeEventListener('abort', onWorkAbort);
        if (e instanceof LatexWorkError) throw e;
        if (ctl.signal.aborted || signal.aborted) throw e;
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
        const message =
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
                    : errorText(e);
        throw new LatexWorkError(message);
      }
    },
    { mode: 'replace', cancellable: true, authority: captureMachine(machine) },
  );
  if (!settled && !latexWork.isRunning(key)) pendingMain.delete(key);
  return settled;
}

// ---- 3. DOI / arXiv Reference Lookup ----

function sameReferenceDoc(a: EditorSnapshot, b: EditorSnapshot): boolean {
  return a.machine === b.machine && a.pane === b.pane && a.path === b.path && a.version === b.version;
}

export function clearReferenceLookup(machine: string): void {
  const key = referenceKey(machine);
  referenceSources.delete(key);
  latexWork.cancel(key);
  latexWork.dismiss(key);
}

/** Cancels/dismisses an active or settled reference lookup if it belonged to a
 * different document or editor version. Hiding the sidebar never calls this. */
export function syncReferenceDocument(snapshot: EditorSnapshot, editor: FileEditorApi): void {
  const key = referenceKey(snapshot.machine);
  const tracked = referenceSources.get(key);
  if (tracked && (!sameReferenceDoc(tracked.source, snapshot) || !editor.currentVersion(tracked.source))) {
    clearReferenceLookup(snapshot.machine);
    return;
  }
  const state = latexWork.get(key);
  if (state?.kind === 'done' && state.value.kind === 'reference') {
    if (!sameReferenceDoc(state.value.source, snapshot) || !editor.currentVersion(state.value.source)) {
      clearReferenceLookup(snapshot.machine);
    }
  }
}

export function startReferenceLookup(snapshot: EditorSnapshot, editor: FileEditorApi, identifier: string) {
  const id = identifier.trim().replace(/^(?:doi|arxiv):\s*/i, '');
  if (!id || snapshot.readOnly) return Promise.resolve(undefined);
  const purpose: 'doi' | 'arxiv' = id.startsWith('10.') ? 'doi' : 'arxiv';
  const key = referenceKey(snapshot.machine);
  referenceSources.set(key, { source: snapshot, editor });

  return latexWork.run(
    key,
    async ({ signal }) => {
      const off = editor.subscribe?.(() => {
        const cur = editor.current?.();
        if (!editor.currentVersion(snapshot) || (cur && cur.pane === snapshot.pane && cur.path !== snapshot.path)) {
          latexWork.cancel(key);
        }
      });
      try {
        const res = await request('/api/m/' + encodeURIComponent(snapshot.machine) + '/p/latex/reference', {
          ...jsonInit('POST', { purpose, id }),
          signal,
        });
        const data = await answer<RecordData>(res);
        if (signal.aborted || !editor.currentVersion(snapshot)) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (data.purpose !== purpose || data.id !== id.toLowerCase()) throw new Error();
        return {
          kind: 'reference',
          source: snapshot,
          identifier,
          key: (purpose + '-' + id.replace(/[^a-z0-9.-]+/gi, '-')).slice(0, 128),
          record: data,
        };
      } catch (e) {
        if (signal.aborted) throw e;
        const code = e instanceof ApiError ? e.code : '';
        throw new LatexWorkError(t(code === 'offline' ? 'latex.offline' : code === 'busy' ? 'latex.wait' : 'latex.noReference'));
      } finally {
        off?.();
      }
    },
    {
      mode: 'replace',
      cancellable: true,
      authority: captureMachine(snapshot.machine),
    },
  );
}

// ---- 4. Bibliography Read ----

export function cancelBibliography(key: string): void {
  const ctl = bibWatchCtls.get(key);
  bibWatchCtls.delete(key);
  if (ctl && !ctl.signal.aborted) ctl.abort();
  if (bibStaleNotices.delete(key)) notifyBib();
  latexWork.cancel(key);
  latexWork.dismiss(key);
}

export function startBibliographyLoad(snapshot: EditorSnapshot, editor: FileEditorApi, names: readonly string[], live: boolean) {
  const key = bibKey(snapshot.machine, snapshot.pane, snapshot.path, names.join('\0'));
  const prior = bibWatchCtls.get(key);
  if (prior && !prior.signal.aborted) prior.abort();
  bibWatchCtls.delete(key);
  if (bibStaleNotices.delete(key)) notifyBib();

  return latexWork.run(
    key,
    async ({ signal }) => {
      const watchCtl = new AbortController();
      bibWatchCtls.set(key, watchCtl);
      let loading = true;

      const onWorkAbort = () => {
        if (!watchCtl.signal.aborted) watchCtl.abort();
      };
      signal.addEventListener('abort', onWorkAbort, { once: true });

      const stale = () => {
        if (watchCtl.signal.aborted) return;
        watchCtl.abort();
        if (bibWatchCtls.get(key) === watchCtl) bibWatchCtls.delete(key);
        bibStaleNotices.set(key, t('latex.bibChanged'));
        notifyBib();
        if (loading) latexWork.cancel(key);
        else latexWork.dismiss(key);
      };

      const texts = new Map<string, string>();
      const dir = snapshot.path.slice(0, snapshot.path.lastIndexOf('/') + 1);
      let total = 0;
      try {
        for (const name of names) {
          const read = async () => {
            const data = await readFileHead(snapshot.machine, dir + name, MAX_SOURCE + 1, watchCtl.signal);
            if (!data || data.length > MAX_SOURCE) throw new Error();
            return {
              text: new TextDecoder('utf-8', { fatal: true }).decode(data),
            };
          };
          const text = live ? await projectText(snapshot, editor, name, watchCtl.signal, stale, read) : (await read()).text;
          if (watchCtl.signal.aborted || signal.aborted) throw new DOMException('Aborted', 'AbortError');
          if (!editor.currentVersion(snapshot)) {
            stale();
            throw new DOMException('Aborted', 'AbortError');
          }
          if (text.length > MAX_SOURCE) throw new Error();
          const size = new TextEncoder().encode(text).length;
          total += size;
          if (size > MAX_SOURCE || total > 2 << 20) throw new Error();
          texts.set(name, text);
        }
        loading = false;
        signal.removeEventListener('abort', onWorkAbort);
        return {
          kind: 'bib',
          source: snapshot,
          editor,
          entries: citationIndex(texts),
          watchCtl,
        };
      } catch (e) {
        loading = false;
        signal.removeEventListener('abort', onWorkAbort);
        if (!watchCtl.signal.aborted) watchCtl.abort();
        if (bibWatchCtls.get(key) === watchCtl) bibWatchCtls.delete(key);
        if (watchCtl.signal.aborted && bibStaleNotices.has(key)) throw new DOMException('Aborted', 'AbortError');
        if (signal.aborted) throw e;
        throw new LatexWorkError(t('latex.badBib'));
      }
    },
    {
      mode: 'replace',
      cancellable: true,
      authority: captureMachine(snapshot.machine),
    },
  );
}
