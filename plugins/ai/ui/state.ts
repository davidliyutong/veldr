// @state assistant-status | Window and assistant activation | status event, reconnect or plugin retirement | reload available tasks and runtime state | cancel retired reads and close overlays | Hub assistant status
// @state-input plugin-activation | Retiring the plugin aborts the current status request
// Zustand state for the Hub AI Assistant: cached hub status and the active
// Explain / Translate result overlay (with the anchor it is placed by: a
// selection's end in an editor, a chat message).
import { create } from 'zustand';
import { invalidateProviderModels } from '@host/providers';
import { locale } from '@host/i18n';
import { readOwner } from '@host/listReader';
import { onReconnect } from '@host/reconnect';
import { useSettings } from '@host/settings';
import type { AnchorRect, FloatAlign } from '@host/float';
import { aiApi, aiErrorText, defaultTargetLanguage } from './api';
import type { AiStatusResponse, ModelInstallState, RuntimeInstallState, RuntimeInstallStatus } from '../shared/contract.ts';

/** What the result overlay is placed by. */
export interface OverlayAnchor {
  /** The anchor in the window; undefined once it is not shown (the overlay
   * goes to the bottom of the workspace). */
  rect(): AnchorRect | undefined;
  /** Tells of its moves the window's events miss (an editor's scrolling). */
  watch?(changed: () => void): () => void;
  /** Which of its edges the overlay lines up with (default start). */
  align?: FloatAlign;
}

/** Editor languages whose text is prose: translated whole, not only its
 * comments. */
const PROSE_LANGUAGES = new Set(['markdown', 'mdx', 'plaintext', 'restructuredtext']);

/** What a selection in an editor of languageId is to a translation. */
export const editorSourceHint = (languageId: string): 'code_comment' | 'text' =>
  PROSE_LANGUAGES.has(languageId) ? 'text' : 'code_comment';

/** Whether a result reads as Markdown: explanations, chat messages and
 * Markdown files; anything else from a file as the text it is. */
export const resultIsMarkdown = (o: Pick<OverlayState, 'task' | 'sourceHint' | 'codeLanguage'>): boolean =>
  o.task === 'explain' || o.sourceHint === 'chat_message' || o.codeLanguage === 'markdown' || o.codeLanguage === 'mdx';

/** Request inputs kept across regenerate and language changes, independent of outcome. */
export interface OverlayRequest {
  task: 'explain' | 'translate';
  text: string;
  filePath?: string;
  codeLanguage?: string;
  surrounding?: { before?: string; after?: string };
  sourceHint?: 'code_comment' | 'chat_message' | 'text';
  targetLanguage: string;
  anchor?: OverlayAnchor;
}

export interface OverlayRunning extends OverlayRequest {
  readonly status: 'running';
}

export interface OverlayReady extends OverlayRequest {
  readonly status: 'ready';
  readonly result: string;
  readonly provider?: string;
  readonly model?: string;
  /** The task's backup wrote the result. */
  readonly fallback?: boolean;
}

export interface OverlayCancelled extends OverlayRequest {
  readonly status: 'cancelled';
}

export interface OverlayError extends OverlayRequest {
  readonly status: 'error';
  readonly error: string;
  /** The failure's code (a model to choose opens the task's settings). */
  readonly errorCode?: string;
}

export type OverlayState = OverlayRunning | OverlayReady | OverlayCancelled | OverlayError;

export type OverlayStatus = OverlayState['status'];

/** Extracts only the independent request inputs so re-running never retains stale outcome fields. */
export function overlayRequest(overlay: OverlayState): OverlayRequest {
  return {
    task: overlay.task,
    text: overlay.text,
    ...(overlay.filePath !== undefined ? { filePath: overlay.filePath } : {}),
    ...(overlay.codeLanguage !== undefined ? { codeLanguage: overlay.codeLanguage } : {}),
    ...(overlay.surrounding !== undefined ? { surrounding: overlay.surrounding } : {}),
    ...(overlay.sourceHint !== undefined ? { sourceHint: overlay.sourceHint } : {}),
    targetLanguage: overlay.targetLanguage,
    ...(overlay.anchor !== undefined ? { anchor: overlay.anchor } : {}),
  };
}

/** Starts a new overlay request in the running phase. */
export function startOverlayRequest(req: OverlayRequest): OverlayRunning {
  return { ...req, status: 'running' };
}

/** Transitions a running overlay to ready; non-running states stay unchanged. */
export function completeOverlayRequest(
  state: OverlayState | undefined,
  res: { result: string; provider?: string; model?: string; fallback?: boolean },
): OverlayState | undefined {
  if (state?.status !== 'running') return state;
  return {
    ...overlayRequest(state),
    status: 'ready',
    result: res.result,
    ...(res.provider !== undefined ? { provider: res.provider } : {}),
    ...(res.model !== undefined ? { model: res.model } : {}),
    ...(res.fallback !== undefined ? { fallback: res.fallback } : {}),
  };
}

/** Transitions a running overlay to error; non-running states stay unchanged. */
export function failOverlayRequest(state: OverlayState | undefined, err: { error: string; errorCode?: string }): OverlayState | undefined {
  if (state?.status !== 'running') return state;
  return {
    ...overlayRequest(state),
    status: 'error',
    error: err.error,
    ...(err.errorCode !== undefined ? { errorCode: err.errorCode } : {}),
  };
}

/** Transitions a running overlay to cancelled; ready, errored or already cancelled overlays stay unchanged. */
export function cancelOverlayRequest(state: OverlayState | undefined): OverlayState | undefined {
  if (state?.status !== 'running') return state;
  return { ...overlayRequest(state), status: 'cancelled' };
}

interface AiStore {
  status?: AiStatusResponse;
  statusLoading: boolean;
  statusError?: string;
  cacheRev: number;
  habitsRev: number;
  overlay?: OverlayState;
  refreshStatus(): Promise<void>;
  handleHubMessage(data: unknown): void;
  openExplain(req: {
    text: string;
    filePath?: string;
    codeLanguage?: string;
    surrounding?: { before?: string; after?: string };
    anchor?: OverlayAnchor;
  }): void;
  openTranslate(req: {
    text: string;
    sourceHint?: 'code_comment' | 'chat_message' | 'text';
    /** The editor's language of a selection from a file. */
    codeLanguage?: string;
    targetLanguage?: string;
    anchor?: OverlayAnchor;
  }): void;
  setTranslateLanguage(lang: string): void;
  /** Asks again for the result shown (a new answer of the same request). */
  regenerateOverlay(): void;
  cancelOverlay(): void;
  closeOverlay(): void;
}

let overlayAbort: AbortController | undefined;
let overlaySeq = 0;

function abortOverlay(): void {
  overlayAbort?.abort();
  overlayAbort = undefined;
}

function runOverlay(next: OverlayRequest): void {
  if (!statusReads.enabled()) return;
  abortOverlay();
  const seq = ++overlaySeq;
  const ac = new AbortController();
  overlayAbort = ac;
  useAi.setState({ overlay: startOverlayRequest(next) });

  const uiLang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  const req =
    next.task === 'explain'
      ? aiApi.runExplain(
          {
            text: next.text,
            language: uiLang,
            filePath: next.filePath,
            codeLanguage: next.codeLanguage,
            surrounding: next.surrounding,
          },
          ac.signal,
        )
      : aiApi.runTranslate(
          {
            text: next.text,
            targetLanguage: next.targetLanguage,
            sourceHint: next.sourceHint,
            codeLanguage: next.codeLanguage,
          },
          ac.signal,
        );

  void req.then(
    (res) => {
      if (seq !== overlaySeq || ac.signal.aborted) return;
      useAi.setState((s) => {
        const updated = completeOverlayRequest(s.overlay, {
          result: res.text,
          provider: res.provider,
          model: res.model,
          fallback: !!res.fallbackFrom,
        });
        return updated === s.overlay ? s : { overlay: updated };
      });
    },
    (err) => {
      if (seq !== overlaySeq || ac.signal.aborted) return;
      useAi.setState((s) => {
        const updated = failOverlayRequest(s.overlay, {
          error: aiErrorText(err),
          errorCode: (err as { code?: string })?.code,
        });
        return updated === s.overlay ? s : { overlay: updated };
      });
    },
  );
}

const statusReads = readOwner(
  async (_key: true, signal) => {
    useAi.setState({ statusLoading: true });
    signal.throwIfAborted();
    return aiApi.status(signal);
  },
  (status) => useAi.setState({ status, statusLoading: false, statusError: undefined }),
  (error) => useAi.setState({ statusLoading: false, statusError: aiErrorText(error) }),
);

export const useAi = create<AiStore>((set, get) => ({
  statusLoading: false,
  cacheRev: 0,
  habitsRev: 0,

  async refreshStatus() {
    await statusReads.load('status', true, 'replace').catch(() => {});
  },

  handleHubMessage(data: unknown) {
    if (!data || typeof data !== 'object') return;
    const ev = data as {
      type?: unknown;
      t?: unknown;
      id?: unknown;
      state?: unknown;
      received?: unknown;
      total?: unknown;
      error?: unknown;
    };
    const kind = typeof ev.type === 'string' ? ev.type : typeof ev.t === 'string' ? ev.t : undefined;
    if (kind === 'cache_changed') {
      set((s) => ({ cacheRev: s.cacheRev + 1 }));
      return;
    }
    if (kind === 'habits_changed') {
      set((s) => ({ habitsRev: s.habitsRev + 1 }));
      return;
    }
    if (kind === 'model_download' && typeof ev.id === 'string' && typeof ev.state === 'string') {
      const state = ev.state as ModelInstallState;
      const cur = get().status;
      if (cur) {
        const models = cur.models.map((m) =>
          m.id === ev.id
            ? {
                ...m,
                state,
                receivedBytes: typeof ev.received === 'number' ? ev.received : undefined,
                totalBytes: typeof ev.total === 'number' ? ev.total : undefined,
                error: typeof ev.error === 'string' ? ev.error : undefined,
              }
            : m,
        );
        set({ status: { ...cur, models } });
      }
      if (state === 'installed' || state === 'not_installed') {
        invalidateProviderModels('local');
        void get().refreshStatus();
      }
      return;
    }
    if (kind === 'runtime_download' && typeof ev.state === 'string') {
      const state = ev.state as RuntimeInstallState;
      const cur = get().status;
      if (cur?.runtime) {
        const runtime: RuntimeInstallStatus = {
          ...cur.runtime,
          state,
          received: typeof ev.received === 'number' ? ev.received : undefined,
          total: typeof ev.total === 'number' ? ev.total : undefined,
          error: typeof ev.error === 'string' ? ev.error : undefined,
        };
        set({ status: { ...cur, runtime } });
      }
      if (state === 'installed' || state === 'not_installed' || state === 'bundled') {
        invalidateProviderModels('local');
        void get().refreshStatus();
      }
    }
  },

  openExplain(req) {
    const defLang = defaultTargetLanguage(locale, String(useSettings.getState().values['ai.translate.defaultLanguage']?.value ?? ''));
    runOverlay({
      task: 'explain',
      text: req.text,
      filePath: req.filePath,
      codeLanguage: req.codeLanguage,
      surrounding: req.surrounding,
      targetLanguage: defLang,
      anchor: req.anchor,
    });
  },

  openTranslate(req) {
    const defLang =
      req.targetLanguage ??
      defaultTargetLanguage(locale, String(useSettings.getState().values['ai.translate.defaultLanguage']?.value ?? ''));
    runOverlay({
      task: 'translate',
      text: req.text,
      sourceHint: req.sourceHint,
      codeLanguage: req.codeLanguage,
      targetLanguage: defLang,
      anchor: req.anchor,
    });
  },

  setTranslateLanguage(lang) {
    const cur = get().overlay;
    if (!cur || cur.task !== 'translate') return;
    runOverlay({ ...overlayRequest(cur), targetLanguage: lang });
  },

  regenerateOverlay() {
    const cur = get().overlay;
    if (cur) runOverlay(overlayRequest(cur));
  },

  cancelOverlay() {
    abortOverlay();
    overlaySeq++;
    set((s) => {
      const updated = cancelOverlayRequest(s.overlay);
      return updated === s.overlay ? s : { overlay: updated };
    });
  },

  closeOverlay() {
    abortOverlay();
    overlaySeq++;
    set({ overlay: undefined });
  },
}));

export function resyncAi() {
  const st = useAi.getState();
  if (st.status || st.statusLoading) void st.refreshStatus();
  useAi.setState((s) => ({ cacheRev: s.cacheRev + 1, habitsRev: s.habitsRev + 1 }));
}

export function bindAi(signal: AbortSignal) {
  statusReads.bind(signal, () => {
    useAi.getState().closeOverlay();
    useAi.setState({ status: undefined, statusLoading: false, statusError: undefined });
  });
  return onReconnect(resyncAi);
}
