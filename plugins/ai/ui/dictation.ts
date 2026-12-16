// @state assistant-dictation | Active composer, terminal or editor document | registration changes or plugin stop | start a new recording on the current target | release pending utterances and expire unsent corrections | Original recording and confirmed message
// @state-input plugin-activation | Retiring the assistant ends recording and waiting sends
// Voice dictation as a session (chat composers, terminals and agent CLIs,
// Monaco editors: the targets in targets.ts). A session starts on the
// target asked for, else the one the keyboard is in or had last, and stays
// until Esc or Done:
// - It listens without a break; each utterance the recognizer ends at a
//   pause is added to the target, never over a selection: a composer's text
//   at its cursor, an editor's at its cursor, and for a terminal the text the
//   HUD holds until Insert (no byte reaches a terminal before).
// - Enter, push-to-talk's release, the HUD's button or a minute without
//   speech pause listening (the HUD stays); the HUD, the microphone button
//   and push-to-talk resume it. A recording lasts at most
//   RECORDING_ROTATE_MS: a longer listening goes on in a new one.
// - With polish on, each utterance is polished before it goes in, with what
//   the session added before as context; Polish rewrites what the session
//   added, in place, while it is as it was added; Undo takes back the last
//   utterance or polish while it is there as it was.
// - What the user finally kept of a dictation (a composer's message when it
//   is sent, an editor's text when the session ends, a terminal's text when
//   inserted) goes to the hub with what was heard, which polishing learns
//   the user's habits from (the hub bounds them); only while polishing is
//   set up.
// Inserts, undos and polishes are recorded for the statistics (events.ts).
import { create } from 'zustand';
import { locale } from '@host/i18n';
import { useSettings } from '@host/settings';
import { useConversationAiHooks } from '@workspace/session-views/conversation/aiHooks';
import { useTerminalAiHooks } from '@host/terminalHooks';
import { AiError, aiApi, aiErrorText } from './api';
import { useEditorDictationTargets, type EditorInsert } from './editorDictation';
import { recordAiEvent } from './events';
import { startSpeechSession, type SpeechClientDeps, type SpeechSession } from './speechClient';
import { useAi } from './state';
import {
  targetRegistration,
  watchTarget,
  resolveActiveDictationTarget,
  type DictationTargetInfo,
  type DictationTargetKind,
} from './targets';

export { resolveActiveDictationTarget, type DictationTargetInfo, type DictationTargetKind } from './targets';

export type DictationPhase = 'idle' | 'connecting' | 'listening' | 'paused' | 'error';

/** Listening pauses after this long without speech (the HUD stays). */
export const SILENCE_PAUSE_MS = 60_000;
/** One recording's longest stretch (the hub ends one at 10 minutes). */
export const RECORDING_ROTATE_MS = 9 * 60_000;
/** How long a chat's dictation waits for its message to be sent to learn
 * what the user kept. */
export const SEND_WAIT_MS = 10 * 60_000;
/** What a polish takes as the text before, at most (characters). */
const CONTEXT_CHARS = 2000;
/** What is sent of each text of a habit (the hub keeps as much). */
const HABIT_CHARS = 1000;
/** The steps a session can take back. */
const MAX_STEPS = 50;
/** A microphone level above it is speech (for the silence pause). */
const SPEECH_RMS = 0.02;

/** Where a step's text is: a composer's offset, an editor's edit, the
 * terminal text's offset. */
type Place = { kind: 'chat'; start: number } | { kind: 'editor'; edit: EditorInsert } | { kind: 'terminal'; start: number };

/** What one utterance or polish wrote. */
interface Step {
  at: Place;
  /** What is there because of it. */
  text: string;
  /** What was there before ('' for an utterance). */
  replaced: string;
  /** A polish: the steps it rewrote, back on Undo. */
  covers?: Step[];
}

interface Session {
  identity: symbol;
  registration: symbol;
  chain: Promise<void>;
  off: () => void;
  target: DictationTargetInfo;
  /** A composer's draft, an editor's text, when the session began (a
   * composer's: or when it last sent). */
  before?: { model?: string; value: string };
  /** What was heard and not kept as a habit yet. */
  raws: string[];
  steps: Step[];
  /** A composer's: where the next utterance goes while the draft is as the
   * last one left it. */
  next?: { pos: number; draft: string };
  /** A terminal's last Insert, taken back with backspaces while nothing was
   * typed there since (one line only). */
  inserted?: { count: number; singleLine: boolean };
}

interface DictationState {
  phase: DictationPhase;
  target?: DictationTargetInfo;
  registration?: symbol;
  backend?: string;
  rms: number;
  error?: string;
  /** The last texts the session added (the HUD shows them). */
  recent: string[];
  /** Utterances heard that are being polished or added. */
  working: number;
  /** A recording ends and its last words come. */
  flushing: boolean;
  /** A polish of what the session added runs. */
  polishing: boolean;
  /** Listening paused itself (no speech for a while). */
  autoPaused: boolean;
  /** A terminal's: the text waiting for Insert. */
  buffer: string;
  canUndo: boolean;

  start(target?: DictationTargetInfo, deps?: SpeechClientDeps): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  toggle(): Promise<void>;
  /** Done: the last words go in (a terminal's text too), then it ends. */
  finish(): Promise<void>;
  /** Esc: it ends now; what was heard and not added yet is dropped. */
  cancel(): void;
  /** Reopens the paused HUD with previously discarded buffer text on target. */
  restore(target: DictationTargetInfo, text: string): void;
  setBuffer(text: string): void;
  insertBuffer(): boolean;
  undo(): boolean;
  polish(): Promise<void>;
  /** The user typed into terminal id: its Insert can no longer be taken back. */
  clearTerminalUndo(id: string): void;
}

let session: Session | undefined;
let speech: SpeechSession | undefined;
/** The recording the level and error callbacks belong to. */
let speechSeq = 0;
let polishAbort: AbortController | undefined;
let silenceTimer: ReturnType<typeof setTimeout> | undefined;
let rotateTimer: ReturnType<typeof setTimeout> | undefined;
let speechDeps: SpeechClientDeps | undefined;
/** Chats whose session ended, waiting for their message to be sent. */
const waitingChats = new Map<
  string,
  { identity: symbol; registration: symbol; before: string; raws: string[]; until: number; release: () => void }
>();

function waitForSend(sess: Session, before: string) {
  const { target, registration } = sess;
  waitingChats.get(target.id)?.release();
  const release = () => {
    if (waitingChats.get(target.id)?.release !== release) return;
    waitingChats.delete(target.id);
    clearTimeout(timer);
    off();
  };
  const timer = setTimeout(release, SEND_WAIT_MS);
  const off = watchTarget(target, () => {
    if (targetRegistration(target) !== registration) release();
  });
  waitingChats.set(target.id, {
    identity: sess.identity,
    registration,
    before,
    raws: [...sess.raws],
    until: Date.now() + SEND_WAIT_MS,
    release,
  });
}

export function disposeDictation() {
  useDictation.getState().cancel();
  for (const pending of waitingChats.values()) pending.release();
  speechDeps = undefined;
}

export function countGraphemes(text: string): number {
  const IntlSeg = (
    Intl as unknown as { Segmenter?: new (loc?: string, o?: { granularity: string }) => { segment(s: string): Iterable<unknown> } }
  ).Segmenter;
  if (IntlSeg) {
    let n = 0;
    for (const _ of new IntlSeg(undefined, { granularity: 'grapheme' }).segment(text)) n++;
    return n;
  }
  return Array.from(text).length;
}

/** Collapses line breaks to spaces when inserting into a terminal whose program
 * has bracketed paste off, so plain paste never emits \r (Enter) early. */
export function normalizeTerminalDictationText(text: string, bracketedPaste: boolean): string {
  const trimmed = text.trim();
  if (bracketedPaste || !/[\r\n]/.test(trimmed)) return trimmed;
  return trimmed.replace(/[ \t]*[\r\n]+[ \t]*/g, ' ').trim();
}

const CJK = /[　-〿぀-ヿ㐀-鿿가-힯＀-￯]/;

/** piece as it follows left: after a word a word of a script with spaces
 * gets one; Chinese, Japanese and Korean, or a space there, none. */
export function spaced(left: string, piece: string): string {
  const a = left.slice(-1);
  const b = piece.charAt(0);
  if (!a || !b || /\s/.test(a) || /\s/.test(b) || CJK.test(a) || CJK.test(b)) return piece;
  return ` ${piece}`;
}

/** What after has in place of the part of before it changed: the text
 * between their common start and end. */
export function changedPart(before: string, after: string): string {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && before.charCodeAt(before.length - 1 - s) === after.charCodeAt(after.length - 1 - s)) s++;
  return after.slice(p, after.length - s);
}

const first = (s: string, n: number) => Array.from(s).slice(0, n).join('');
const last = (s: string, n: number) => {
  const a = Array.from(s);
  return a.slice(Math.max(0, a.length - n)).join('');
};
const polishReady = () => Boolean(useAi.getState().status?.tasks?.polish?.ready);
const autoPolish = () => Boolean(useSettings.getState().values['ai.speech.autoPolish']?.value) && polishReady();
const uiLanguage = () => (locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en');
const composer = (id: string) => useConversationAiHooks.getState().composers[id];
const editorOf = (id: string) => useEditorDictationTargets.getState().targets[id];

/** What target holds when a session begins on it. */
function beginning(target: DictationTargetInfo): Session['before'] {
  if (target.kind === 'chat') {
    const c = composer(target.id);
    return c ? { value: c.getDraft() } : undefined;
  }
  if (target.kind === 'editor') {
    const t = editorOf(target.id)?.text();
    return t ? { model: t.model, value: t.value } : undefined;
  }
  return undefined;
}

/** Sends a dictation the user kept, as a habit polishing learns from. */
function keepHabit(surface: DictationTargetKind, raws: readonly string[], kept: string): void {
  if (!polishReady()) return;
  const heard = raws.reduce((acc, r) => acc + spaced(acc, r.trim()), '').trim();
  const final = kept.trim();
  if (!heard || !final) return;
  // Far longer than what was heard: the user's other edits are in it.
  if (Array.from(final).length > Array.from(heard).length * 4 + 200) return;
  void aiApi.addHabit({ surface, raw: first(heard, HABIT_CHARS), final: first(final, HABIT_CHARS) }).catch(() => {});
}

/** The text the session added, as it is now (the polish context). */
const added = (sess: Session) => sess.steps.map((s) => s.text).join('');

function update(sess: Session | undefined = session): void {
  if (!sess) return;
  const recent = sess.steps
    .slice(-2)
    .map((s) => s.text.trim())
    .filter(Boolean);
  const canUndo = sess.steps.length > 0 || !!sess.inserted?.singleLine;
  useDictation.setState({ recent, canUndo });
}

function pushStep(sess: Session, step: Step): void {
  sess.steps.push(step);
  if (sess.steps.length > MAX_STEPS) sess.steps.splice(0, sess.steps.length - MAX_STEPS);
}

/** Where a composer holds text: at start, or else the one place it is. */
function findIn(draft: string, start: number, text: string): number | undefined {
  if (draft.slice(start, start + text.length) === text) return start;
  const i = draft.indexOf(text);
  return i >= 0 && draft.indexOf(text, i + 1) < 0 ? i : undefined;
}

/** Writes text where the session's next utterance goes; the step. */
function put(sess: Session, text: string): Step | undefined {
  const t = sess.target;
  if (t.kind === 'chat') {
    const c = composer(t.id);
    if (!c || c.viewOnly) return undefined;
    const draft = c.getDraft();
    const pos = sess.next && sess.next.draft === draft ? sess.next.pos : Math.min(c.caret?.() ?? draft.length, draft.length);
    const piece = spaced(draft.slice(0, pos), text);
    if (c.replaceRange) {
      if (!c.replaceRange(pos, pos, piece)) return undefined;
    } else c.setDraft(draft.slice(0, pos) + piece + draft.slice(pos));
    sess.next = { pos: pos + piece.length, draft: c.getDraft() };
    return { at: { kind: 'chat', start: pos }, text: piece, replaced: '' };
  }
  if (t.kind === 'editor') {
    const ed = editorOf(t.id);
    if (!ed) return undefined;
    if (ed.readOnly()) {
      useDictation.setState({ error: aiErrorText(new AiError('read_only', 'read_only')) });
      return undefined;
    }
    const prev = sess.steps.at(-1);
    const follows = prev?.at.kind === 'editor' && ed.canUndo(prev.at.edit);
    const piece = follows ? spaced(prev.text, text) : text;
    const edit = ed.insert(piece);
    return edit ? { at: { kind: 'editor', edit }, text: piece, replaced: '' } : undefined;
  }
  const buf = useDictation.getState().buffer;
  const piece = spaced(buf, text);
  useDictation.setState({ buffer: buf + piece });
  return { at: { kind: 'terminal', start: buf.length }, text: piece, replaced: '' };
}

/** Puts back what step replaced in place of its text; false when its text
 * is no longer there as it wrote it. */
function revert(sess: Session, step: Step): boolean {
  const at = step.at;
  if (at.kind === 'chat') {
    const c = composer(sess.target.id);
    if (!c?.replaceRange) return false;
    const draft = c.getDraft();
    const start = findIn(draft, at.start, step.text);
    if (start === undefined || !c.replaceRange(start, start + step.text.length, step.replaced)) return false;
    sess.next = { pos: start + step.replaced.length, draft: c.getDraft() };
    return true;
  }
  if (at.kind === 'editor') {
    const ed = editorOf(sess.target.id);
    return !!ed && ed.undo(at.edit);
  }
  const buf = useDictation.getState().buffer;
  const start = findIn(buf, at.start, step.text);
  if (start === undefined) return false;
  useDictation.setState({ buffer: buf.slice(0, start) + step.replaced + buf.slice(start + step.text.length) });
  return true;
}

/** The last steps that follow each other in one place, and their text. */
function lastRun(sess: Session): Step[] {
  const run: Step[] = [];
  for (let i = sess.steps.length - 1; i >= 0; i--) {
    const s = sess.steps[i]!;
    const next = run[0];
    if (next) {
      const a = s.at;
      const b = next.at;
      const joins =
        (a.kind === 'chat' && b.kind === 'chat' && a.start + s.text.length === b.start) ||
        (a.kind === 'terminal' && b.kind === 'terminal' && a.start + s.text.length === b.start) ||
        (a.kind === 'editor' && b.kind === 'editor' && a.edit.model === b.edit.model && a.edit.start + s.text.length === b.edit.start);
      if (!joins) break;
    }
    run.unshift(s);
  }
  return run;
}

async function addUtterance(sess: Session, raw: string): Promise<void> {
  if (session !== sess) return;
  let text = raw;
  if (autoPolish()) {
    const ac = new AbortController();
    polishAbort = ac;
    try {
      const context = last(added(sess), CONTEXT_CHARS).trim();
      const res = await aiApi.runPolish(
        { text: raw, language: uiLanguage(), surface: sess.target.kind, ...(context ? { context } : {}) },
        ac.signal,
      );
      if (session !== sess) return;
      if (res.text.trim()) {
        text = res.text.trim();
        recordAiEvent({ type: 'dictation.polish', chars: countGraphemes(text), surface: sess.target.kind });
      }
    } catch (e) {
      if (ac.signal.aborted || session !== sess) return;
      // The words go in as heard.
      useDictation.setState({ error: aiErrorText(e) });
    } finally {
      if (polishAbort === ac) polishAbort = undefined;
    }
  }
  if (session !== sess) return;
  sess.before ??= beginning(sess.target);
  const step = put(sess, text);
  if (!step) return;
  sess.raws.push(raw);
  pushStep(sess, step);
  if (sess.target.kind !== 'terminal')
    recordAiEvent({ type: 'dictation.insert', chars: countGraphemes(step.text), surface: sess.target.kind });
  update(sess);
}

/** An utterance the recognizer ended: added after those before it. */
function heard(sess: Session, text: string): void {
  const raw = text.trim();
  if (!raw || session !== sess) return;
  resetSilenceTimer();
  useDictation.setState((s) => ({ working: s.working + 1 }));
  sess.chain = sess.chain
    .then(() => addUtterance(sess, raw))
    .catch(() => {})
    .finally(() => {
      if (session === sess) useDictation.setState((s) => ({ working: Math.max(0, s.working - 1) }));
    });
}

function stopTimers(): void {
  if (silenceTimer !== undefined) clearTimeout(silenceTimer);
  if (rotateTimer !== undefined) clearTimeout(rotateTimer);
  silenceTimer = undefined;
  rotateTimer = undefined;
}

function resetSilenceTimer(): void {
  if (!speech) return;
  if (silenceTimer !== undefined) clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    silenceTimer = undefined;
    if (!speech || useDictation.getState().phase !== 'listening') return;
    const owner = session;
    void useDictation
      .getState()
      .pause()
      .then(() => {
        if (session === owner && useDictation.getState().phase === 'paused') useDictation.setState({ autoPaused: true });
      });
  }, SILENCE_PAUSE_MS);
}

function startTimers(): void {
  stopTimers();
  resetSilenceTimer();
  rotateTimer = setTimeout(() => {
    const s = speech;
    if (!s || !session) return;
    // The last words of this one come while the next listens.
    speech = undefined;
    void s.stop();
    void listen(true);
  }, RECORDING_ROTATE_MS);
}

/** Opens a recording for the session (again: the HUD stays as it is). */
async function listen(again = false): Promise<void> {
  const sess = session;
  if (!sess) return;
  const seq = ++speechSeq;
  if (!again) useDictation.setState({ phase: 'connecting', flushing: false, autoPaused: false, error: undefined, rms: 0 });
  try {
    const s = await startSpeechSession(
      {
        onReady: (backend) => {
          if (seq === speechSeq && session === sess && useDictation.getState().phase === 'connecting')
            useDictation.setState({ phase: 'listening', backend });
        },
        // Words of an earlier recording of the session count too (the last
        // ones come after it stopped).
        onSegment: (text) => heard(sess, text),
        onFinal: (text) => heard(sess, text),
        onLevel: (rms) => {
          if (seq !== speechSeq) return;
          if (rms > SPEECH_RMS) resetSilenceTimer();
          if (useDictation.getState().phase === 'listening') useDictation.setState({ rms });
        },
        onError: (msg) => {
          if (seq !== speechSeq || session !== sess) return;
          speech = undefined;
          stopTimers();
          useDictation.setState({ phase: 'paused', error: msg, rms: 0, flushing: false });
        },
      },
      speechDeps,
    );
    if (seq !== speechSeq || session !== sess) {
      s.cancel();
      return;
    }
    speech = s;
    if (useDictation.getState().phase === 'connecting') useDictation.setState({ phase: 'listening' });
    startTimers();
  } catch (e) {
    if (seq !== speechSeq || session !== sess) return;
    useDictation.setState({ phase: 'paused', error: aiErrorText(e), rms: 0 });
  }
}

const IDLE: Partial<DictationState> = {
  phase: 'idle',
  target: undefined,
  registration: undefined,
  rms: 0,
  error: undefined,
  recent: [],
  working: 0,
  flushing: false,
  polishing: false,
  autoPaused: false,
  buffer: '',
  canUndo: false,
};

/** Ends sess: what it kept is learned from (a chat's when sent). */
function end(sess: Session): void {
  if (session !== sess) return;
  sess.off();
  const t = sess.target;
  if (sess.raws.length > 0 && targetRegistration(t) === sess.registration) {
    if (t.kind === 'chat' && sess.before) {
      waitForSend(sess, sess.before.value);
    } else if (t.kind === 'editor' && sess.before?.model) {
      const cur = editorOf(t.id)?.text();
      if (cur && cur.model === sess.before.model) keepHabit('editor', sess.raws, changedPart(sess.before.value, cur.value));
    }
  }
  session = undefined;
  speechSeq++;
  stopTimers();
  polishAbort?.abort();
  polishAbort = undefined;
  const s = speech;
  speech = undefined;
  s?.cancel();
  useDictation.setState(IDLE);
}

function chatOwner(id: string) {
  return session?.target.kind === 'chat' && session.target.id === id ? session.identity : waitingChats.get(id)?.identity;
}

export function prepareDictationSend(id: string) {
  const owner = chatOwner(id);
  if (!owner) return;
  return (text: string) => {
    if (chatOwner(id) === owner) dictationComposerSent(id, text);
  };
}

/** A composer sent its draft, text: what a dictation into it became. */
export function dictationComposerSent(id: string, text: string): void {
  const sess = session;
  if (sess?.target.kind === 'chat' && sess.target.id === id) {
    if (sess.before) keepHabit('chat', sess.raws, changedPart(sess.before.value, text));
    // Sent: what follows starts from the draft left, and takes nothing back.
    sess.raws = [];
    sess.steps = [];
    sess.next = undefined;
    // Read again right before the next utterance (the draft is cleared
    // once the message is taken).
    sess.before = undefined;
    update(sess);
    return;
  }
  const w = waitingChats.get(id);
  if (!w) return;
  w.release();
  if (Date.now() <= w.until && targetRegistration({ kind: 'chat', id }) === w.registration)
    keepHabit('chat', w.raws, changedPart(w.before, text));
}

// Capture the destination before stopping a previous recording. A new
// mount at the same address cannot inherit its speech, polish or undo.
function begin(target: DictationTargetInfo, registration: symbol, raws: string[] = [], steps: Step[] = []): Session {
  session?.off();
  if (target.kind === 'chat') waitingChats.get(target.id)?.release();
  const next: Session = {
    identity: Symbol(),
    target,
    registration,
    raws,
    steps,
    before: beginning(target),
    chain: Promise.resolve(),
    off: () => offTarget(),
  };
  const offTarget = watchTarget(target, () => {
    if (session === next && targetRegistration(target) !== registration) end(next);
  });
  session = next;
  return next;
}

export const useDictation = create<DictationState>((set, get) => ({
  phase: 'idle',
  rms: 0,
  recent: [],
  working: 0,
  flushing: false,
  polishing: false,
  autoPaused: false,
  buffer: '',
  canUndo: false,

  async start(explicit, deps) {
    if (deps) speechDeps = deps;
    const cur = session;
    const destination = explicit ?? cur?.target ?? resolveActiveDictationTarget();
    const registration = destination && targetRegistration(destination);
    if (!destination || !registration) {
      if (!cur) set({ ...IDLE, phase: 'error', error: aiErrorText(new AiError('no_target', 'no_target')) });
      return;
    }
    if (cur) {
      const same = !explicit || (explicit.kind === cur.target.kind && explicit.id === cur.target.id);
      if (same) return get().resume();
      // Stop active capture cleanly without auto-inserting into the old target.
      const s = speech;
      speech = undefined;
      stopTimers();
      if (s) {
        set({ flushing: true, rms: 0 });
        await s.stop();
      } else if (get().phase === 'connecting' || get().phase === 'listening') {
        speechSeq++;
      }
      await cur.chain;
      if (session !== cur) return;
      if (targetRegistration(destination) !== registration) {
        set({ phase: 'paused', flushing: false, rms: 0 });
        return;
      }
      const pendingBuffer = get().buffer;
      if (pendingBuffer.trim()) {
        const target = destination;
        const keptSteps = cur.steps.filter((st) => st.at.kind === 'terminal');
        const nextSess = begin(target, registration, [...cur.raws], keptSteps);
        speechSeq++;
        polishAbort?.abort();
        polishAbort = undefined;
        set({
          phase: 'paused',
          target,
          registration,
          rms: 0,
          error: undefined,
          flushing: false,
          polishing: false,
          autoPaused: false,
          buffer: pendingBuffer,
          canUndo: keptSteps.length > 0,
        });
        update(nextSess);
        return;
      }
      end(cur);
    }
    if (session || targetRegistration(destination) !== registration) return;
    begin(destination, registration);
    set({ ...IDLE, phase: 'connecting', target: destination, registration });
    await listen();
  },

  async pause() {
    if (!session) return;
    const s = speech;
    speech = undefined;
    stopTimers();
    if (!s) {
      // Still connecting: the recording is dropped when it opens.
      if (get().phase === 'connecting' || get().phase === 'listening') {
        speechSeq++;
        set({ phase: 'paused', rms: 0 });
      }
      return;
    }
    const seq = speechSeq;
    set({ phase: 'paused', rms: 0, flushing: true });
    await s.stop();
    if (seq === speechSeq) set({ flushing: false });
  },

  async resume() {
    if (!session || speech || get().phase === 'connecting' || get().phase === 'listening') return;
    await listen();
  },

  async toggle() {
    const p = get().phase;
    if (p === 'listening' || p === 'connecting') await get().pause();
    else if (session) await get().resume();
    else await get().start();
  },

  async finish() {
    const sess = session;
    if (!sess) {
      set(IDLE);
      return;
    }
    const s = speech;
    speech = undefined;
    stopTimers();
    if (s) {
      set({ flushing: true, rms: 0 });
      await s.stop();
    }
    await sess.chain;
    if (session !== sess) return;
    if (sess.target.kind === 'terminal') get().insertBuffer();
    end(sess);
  },

  cancel() {
    if (session) end(session);
    else set(IDLE);
  },

  restore(target, text) {
    if (get().phase !== 'idle' || !text.trim()) return;
    const registration = targetRegistration(target);
    if (!registration) return;
    begin(target, registration);
    set({ ...IDLE, phase: 'paused', target, registration, buffer: text });
  },

  setBuffer(text) {
    set({ buffer: text });
  },

  insertBuffer() {
    const sess = session;
    const text = get().buffer.trim();
    if (!sess || !text) return false;
    if (sess.target.kind === 'terminal') {
      const term = useTerminalAiHooks.getState().targets[sess.target.id];
      if (!term) return false;
      const sendText = normalizeTerminalDictationText(text, term.bracketedPaste?.() ?? false);
      if (!sendText) return false;
      term.insertText(sendText);
      const count = countGraphemes(sendText);
      recordAiEvent({ type: 'dictation.insert', chars: count, surface: 'terminal' });
      keepHabit('terminal', sess.raws, sendText);
      sess.raws = [];
      sess.steps = [];
      sess.inserted = { count, singleLine: !/[\r\n]/.test(sendText) };
      set({ buffer: '' });
      update(sess);
      return true;
    }
    sess.before ??= beginning(sess.target);
    const step = put(sess, text);
    if (!step) return false;
    sess.steps = sess.steps.filter((st) => st.at.kind !== 'terminal');
    pushStep(sess, step);
    recordAiEvent({ type: 'dictation.insert', chars: countGraphemes(step.text), surface: sess.target.kind });
    set({ buffer: '' });
    update(sess);
    return true;
  },

  undo() {
    const sess = session;
    if (!sess) return false;
    const step = sess.steps.at(-1);
    if (!step) {
      const ins = sess.inserted;
      const term = useTerminalAiHooks.getState().targets[sess.target.id];
      if (!ins?.singleLine || !term) return false;
      term.sendBackspaces(ins.count);
      sess.inserted = undefined;
      recordAiEvent({ type: 'dictation.undo', chars: ins.count, surface: 'terminal' });
      update(sess);
      return true;
    }
    if (!revert(sess, step)) {
      // Changed since: nothing of it can be taken back.
      sess.steps = [];
      update(sess);
      return false;
    }
    sess.steps.pop();
    if (step.covers) sess.steps.push(...step.covers);
    else {
      sess.raws.pop();
      recordAiEvent({ type: 'dictation.undo', chars: countGraphemes(step.text), surface: sess.target.kind });
    }
    update(sess);
    return true;
  },

  async polish() {
    const sess = session;
    if (!sess || !polishReady() || get().polishing) return;
    set({ polishing: true, error: undefined });
    const ac = new AbortController();
    polishAbort = ac;
    try {
      await sess.chain;
      if (session !== sess) return;
      const run = lastRun(sess);
      const before = run.map((s) => s.text).join('');
      const text = before.trim();
      if (!text) return;
      const res = await aiApi.runPolish({ text, language: uiLanguage(), surface: sess.target.kind }, ac.signal);
      if (session !== sess || ac.signal.aborted) return;
      const polished = res.text.trim();
      if (!polished || polished === text) return;
      // Keep the space it began with.
      const lead = before.slice(0, before.length - before.trimStart().length);
      const replacement = lead + polished;
      const head = run[0]!.at;
      let at: Place | undefined;
      if (head.kind === 'chat') {
        const c = composer(sess.target.id);
        const draft = c?.getDraft() ?? '';
        const start = findIn(draft, head.start, before);
        if (c?.replaceRange && start !== undefined && c.replaceRange(start, start + before.length, replacement)) {
          sess.next = { pos: start + replacement.length, draft: c.getDraft() };
          at = { kind: 'chat', start };
        }
      } else if (head.kind === 'editor') {
        const edit = editorOf(sess.target.id)?.replaceText(head.edit.model, head.edit.start, before, replacement);
        if (edit) at = { kind: 'editor', edit };
      } else {
        const buf = get().buffer;
        const start = findIn(buf, head.start, before);
        if (start !== undefined) {
          set({ buffer: buf.slice(0, start) + replacement + buf.slice(start + before.length) });
          at = { kind: 'terminal', start };
        }
      }
      if (!at) {
        set({ error: aiErrorText(new AiError('changed', 'changed')) });
        return;
      }
      sess.steps.splice(sess.steps.length - run.length, run.length, { at, text: replacement, replaced: before, covers: run });
      recordAiEvent({ type: 'dictation.polish', chars: countGraphemes(polished), surface: sess.target.kind });
      update(sess);
    } catch (e) {
      if (!ac.signal.aborted && session === sess) set({ error: aiErrorText(e) });
    } finally {
      if (polishAbort === ac) polishAbort = undefined;
      if (session === sess) set({ polishing: false });
    }
  },

  clearTerminalUndo(id) {
    const sess = session;
    if (sess?.target.kind === 'terminal' && sess.target.id === id && sess.inserted) {
      sess.inserted = undefined;
      update(sess);
    }
  },
}));
