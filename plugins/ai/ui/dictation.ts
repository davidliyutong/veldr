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

export interface DictationIdle {
  readonly phase: 'idle';
}

export interface DictationError {
  readonly phase: 'error';
}

export interface DictationConnecting {
  readonly phase: 'connecting';
}

export interface DictationListening {
  readonly phase: 'listening';
}

export interface DictationFlushing {
  readonly phase: 'flushing';
}

export interface DictationSwitching {
  readonly phase: 'switching';
}

export interface DictationEnding {
  readonly phase: 'ending';
}

export interface DictationPaused {
  readonly phase: 'paused';
  /** Listening paused itself after silence rather than by user action. */
  readonly auto: boolean;
}

export type DictationLifecycle =
  | DictationIdle
  | DictationError
  | DictationConnecting
  | DictationListening
  | DictationFlushing
  | DictationSwitching
  | DictationEnding
  | DictationPaused;

export type DictationPhase = DictationLifecycle['phase'];

export type DictationTransition<TNext extends DictationLifecycle> =
  { readonly transitioned: true; readonly state: TNext } | { readonly transitioned: false; readonly state: DictationLifecycle };

const DICTATION_IDLE: DictationIdle = Object.freeze({ phase: 'idle' });
const DICTATION_ERROR: DictationError = Object.freeze({ phase: 'error' });
const DICTATION_CONNECTING: DictationConnecting = Object.freeze({ phase: 'connecting' });
const DICTATION_LISTENING: DictationListening = Object.freeze({ phase: 'listening' });
const DICTATION_FLUSHING: DictationFlushing = Object.freeze({ phase: 'flushing' });
const DICTATION_SWITCHING: DictationSwitching = Object.freeze({ phase: 'switching' });
const DICTATION_ENDING: DictationEnding = Object.freeze({ phase: 'ending' });
const DICTATION_PAUSED_MANUAL: DictationPaused = Object.freeze({ phase: 'paused', auto: false });
const DICTATION_PAUSED_AUTO: DictationPaused = Object.freeze({ phase: 'paused', auto: true });

/** Projects any dictation state down to its pure lifecycle fields. */
export function lifecycleOf(state: DictationLifecycle): DictationLifecycle {
  switch (state.phase) {
    case 'idle':
      return DICTATION_IDLE;
    case 'error':
      return DICTATION_ERROR;
    case 'connecting':
      return DICTATION_CONNECTING;
    case 'listening':
      return DICTATION_LISTENING;
    case 'flushing':
      return DICTATION_FLUSHING;
    case 'switching':
      return DICTATION_SWITCHING;
    case 'ending':
      return DICTATION_ENDING;
    case 'paused':
      return state.auto ? DICTATION_PAUSED_AUTO : DICTATION_PAUSED_MANUAL;
  }
}

/** Whether the dictation session is currently connecting or actively listening. */
export function isDictationLive(phase: DictationPhase): boolean {
  return phase === 'connecting' || phase === 'listening';
}

/** Whether dictation is flushing, switching targets, or ending a session. */
export function isDictationBusy(phase: DictationPhase): boolean {
  return phase === 'flushing' || phase === 'switching' || phase === 'ending';
}

/** Whether dictation holds an active target session (not idle or no-target error). */
export function hasDictationSession(phase: DictationPhase): boolean {
  return phase !== 'idle' && phase !== 'error';
}

/** Whether the dictation HUD should be shown. */
export function isDictationVisible(phase: DictationPhase): boolean {
  return phase !== 'idle';
}

/** Initial phase: no active dictation session. */
export function createDictationLifecycle(): DictationLifecycle {
  return DICTATION_IDLE;
}

/** Enters the no-target error phase when no session is open. */
export function failDictationTarget(state: DictationLifecycle): DictationTransition<DictationError> {
  if (hasDictationSession(state.phase)) return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_ERROR };
}

/** Reopens a paused session from idle (e.g. restoring discarded terminal text). */
export function restoreDictationPaused(state: DictationLifecycle): DictationTransition<DictationPaused> {
  if (state.phase !== 'idle') return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_PAUSED_MANUAL };
}

/** Starts or resumes opening a speech recording from any non-live, non-switching, non-ending phase. */
export function beginDictationConnect(state: DictationLifecycle): DictationTransition<DictationConnecting> {
  if (isDictationLive(state.phase) || state.phase === 'switching' || state.phase === 'ending') {
    return { transitioned: false, state };
  }
  return { transitioned: true, state: DICTATION_CONNECTING };
}

/** Marks a connecting recording as actively listening. */
export function markDictationListening(state: DictationLifecycle): DictationTransition<DictationListening> {
  if (state.phase !== 'connecting') return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_LISTENING };
}

/** Stops an active recording and waits for its trailing transcript while staying in the session. */
export function beginDictationFlush(state: DictationLifecycle): DictationTransition<DictationFlushing> {
  if (!isDictationLive(state.phase)) return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_FLUSHING };
}

/** Enters exclusive target-switch handoff from any non-ending active session phase. */
export function beginDictationSwitch(state: DictationLifecycle): DictationTransition<DictationSwitching> {
  if (!hasDictationSession(state.phase) || state.phase === 'ending' || state.phase === 'switching') {
    return { transitioned: false, state };
  }
  return { transitioned: true, state: DICTATION_SWITCHING };
}

/** Enters exclusive session teardown while waiting for stopping recordings and pending writes. */
export function beginDictationEnd(state: DictationLifecycle): DictationTransition<DictationEnding> {
  if (!hasDictationSession(state.phase) || state.phase === 'ending') return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_ENDING };
}

/** Transitions any non-ending active session phase into a manual pause. */
export function pauseDictation(state: DictationLifecycle): DictationTransition<DictationPaused> {
  if (!hasDictationSession(state.phase) || state.phase === 'ending' || (state.phase === 'paused' && !state.auto)) {
    return { transitioned: false, state };
  }
  return { transitioned: true, state: DICTATION_PAUSED_MANUAL };
}

/** Marks a manually paused session as paused by silence timeout. */
export function markDictationAutoPaused(state: DictationLifecycle): DictationTransition<DictationPaused> {
  if (state.phase !== 'paused' || state.auto) return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_PAUSED_AUTO };
}

/** Ends any open session or error back to idle. */
export function endDictation(state: DictationLifecycle): DictationTransition<DictationIdle> {
  if (state.phase === 'idle') return { transitioned: false, state };
  return { transitioned: true, state: DICTATION_IDLE };
}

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
  /** Recordings stopped (or errored with queued utterances) whose trailing text is still draining,
   * mapped to an optional cancel callback while their hub stop() is still in flight. */
  stopping: Map<Promise<void>, (() => void) | undefined>;
  /** Token for the latest in-flight target switch; overwritten when a newer switch supersedes it. */
  switching?: symbol;
  /** Exclusive teardown promise once finish() has started for this session. */
  ending?: Promise<void>;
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

interface DictationSessionFields {
  target?: DictationTargetInfo;
  registration?: symbol;
  rms: number;
  error?: string;
  /** The last texts the session added (the HUD shows them). */
  recent: string[];
  /** Utterances heard that are being polished or added. */
  working: number;
  /** A polish of what the session added runs. */
  polishing: boolean;
  /** A terminal's: the text waiting for Insert. */
  buffer: string;
  canUndo: boolean;
}

interface Recording {
  /** Aborts in-flight startup and uniquely identifies this recording attempt. */
  readonly abort: AbortController;
  /** Live speech session once startSpeechSession resolves. */
  session?: SpeechSession;
  /** Per-recording utterance queue ordered behind recordings already stopping when this one started. */
  queue: Promise<void>;
}

interface DictationActions {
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

type DictationState = DictationLifecycle & DictationSessionFields & DictationActions;

let session: Session | undefined;
/** Active or starting recording for the current session. */
let recording: Recording | undefined;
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

/** Queues an utterance on rec so earlier overlapping recordings enter sess.chain first. */
function queueUtterance(sess: Session, rec: Recording, text: string): void {
  const raw = text.trim();
  if (!raw || session !== sess) return;
  resetSilenceTimer();
  useDictation.setState((s) => ({ working: s.working + 1 }));
  rec.queue = rec.queue.then(() => heard(sess, raw));
}

/** An utterance the recognizer ended: added after those before it. */
function heard(sess: Session, raw: string): void {
  if (session !== sess) return;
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

function withLifecycle(state: DictationState, next: DictationLifecycle, patch?: Partial<DictationSessionFields>): DictationState {
  const base: DictationSessionFields & DictationActions = {
    target: state.target,
    registration: state.registration,
    rms: state.rms,
    error: state.error,
    recent: state.recent,
    working: state.working,
    polishing: state.polishing,
    buffer: state.buffer,
    canUndo: state.canUndo,
    start: state.start,
    pause: state.pause,
    resume: state.resume,
    toggle: state.toggle,
    finish: state.finish,
    cancel: state.cancel,
    restore: state.restore,
    setBuffer: state.setBuffer,
    insertBuffer: state.insertBuffer,
    undo: state.undo,
    polish: state.polish,
    clearTerminalUndo: state.clearTerminalUndo,
  };
  return { ...base, ...patch, ...lifecycleOf(next) };
}

function setDictation(next: DictationLifecycle, patch?: Partial<DictationSessionFields>): void {
  useDictation.setState((s) => withLifecycle(s, next, patch), true);
}

/** Tracks a stopping recording on sess so finish(), target switches, and later
 * recordings wait for its stop and queued utterances; resolves once this recording's
 * own stop() settles so pause() is not blocked by an earlier stopping recording. */
function stopRecording(sess: Session, rec: Recording, s: SpeechSession): Promise<string> {
  let settled = false;
  const stopDone = s.stop();
  const drained = stopDone
    .then(async () => {
      settled = true;
      let q: Promise<void> | undefined;
      while (q !== rec.queue) {
        q = rec.queue;
        await q;
      }
    })
    .finally(() => {
      sess.stopping.delete(drained);
    });
  sess.stopping.set(drained, () => {
    if (!settled) s.cancel();
  });
  return stopDone;
}

function resetSilenceTimer(): void {
  if (!recording?.session) return;
  if (silenceTimer !== undefined) clearTimeout(silenceTimer);
  const rec = recording;
  silenceTimer = setTimeout(() => {
    silenceTimer = undefined;
    if (recording !== rec || useDictation.getState().phase !== 'listening') return;
    const owner = session;
    void useDictation
      .getState()
      .pause()
      .then(() => {
        if (session === owner) {
          const next = markDictationAutoPaused(lifecycleOf(useDictation.getState()));
          if (next.transitioned) setDictation(next.state);
        }
      });
  }, SILENCE_PAUSE_MS);
}

function startTimers(): void {
  stopTimers();
  resetSilenceTimer();
  rotateTimer = setTimeout(() => {
    const sess = session;
    const rec = recording;
    if (!sess || !rec?.session || useDictation.getState().phase !== 'listening') return;
    // The last words of this one come while the next listens.
    recording = undefined;
    void stopRecording(sess, rec, rec.session);
    void listen(true);
  }, RECORDING_ROTATE_MS);
}

/** Opens a recording for the session (again: the HUD stays as it is). */
async function listen(again = false, patch?: Partial<DictationSessionFields>): Promise<void> {
  const sess = session;
  if (!sess) return;
  if (again) {
    if (useDictation.getState().phase !== 'listening') return;
  } else {
    const next = beginDictationConnect(lifecycleOf(useDictation.getState()));
    if (!next.transitioned) return;
    setDictation(next.state, { error: undefined, rms: 0, ...patch });
  }
  const rec: Recording = {
    abort: new AbortController(),
    queue:
      sess.stopping.size > 0
        ? Promise.all([...sess.stopping.keys()]).then(
            () => {},
            () => {},
          )
        : Promise.resolve(),
  };
  recording = rec;
  try {
    const s = await startSpeechSession(
      {
        // Words of an earlier recording of the session count too (the last
        // ones come after it stopped).
        onSegment: (text) => queueUtterance(sess, rec, text),
        onFinal: (text) => queueUtterance(sess, rec, text),
        onLevel: (rms) => {
          if (recording !== rec) return;
          if (rms > SPEECH_RMS) resetSilenceTimer();
          if (useDictation.getState().phase === 'listening') useDictation.setState({ rms });
        },
        onError: (msg) => {
          if (session !== sess) return;
          if (recording === rec) {
            recording = undefined;
            stopTimers();
            const pending = rec.queue.finally(() => {
              sess.stopping.delete(pending);
            });
            sess.stopping.set(pending, undefined);
            const next = pauseDictation(lifecycleOf(useDictation.getState()));
            if (next.transitioned) setDictation(next.state, { error: msg, rms: 0 });
            return;
          }
          useDictation.setState({ error: msg });
        },
      },
      speechDeps,
      rec.abort.signal,
    );
    if (recording !== rec || session !== sess || !isDictationLive(useDictation.getState().phase)) {
      s.cancel();
      return;
    }
    rec.session = s;
    const next = markDictationListening(lifecycleOf(useDictation.getState()));
    if (next.transitioned) setDictation(next.state);
    startTimers();
  } catch (e) {
    if (recording !== rec || session !== sess || rec.abort.signal.aborted) return;
    recording = undefined;
    const next = pauseDictation(lifecycleOf(useDictation.getState()));
    if (next.transitioned) setDictation(next.state, { error: aiErrorText(e), rms: 0 });
  }
}

const IDLE_FIELDS: DictationSessionFields = {
  target: undefined,
  registration: undefined,
  rms: 0,
  error: undefined,
  recent: [],
  working: 0,
  polishing: false,
  buffer: '',
  canUndo: false,
};

/** Aborts any starting recording and cancels any live one. */
function cancelRecording(): void {
  const rec = recording;
  recording = undefined;
  if (!rec) return;
  rec.abort.abort();
  rec.session?.cancel();
}

/** Ends sess: what it kept is learned from (a chat's when sent). */
function end(sess: Session): void {
  if (session !== sess) return;
  sess.switching = undefined;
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
  stopTimers();
  polishAbort?.abort();
  polishAbort = undefined;
  cancelRecording();
  for (const cancel of sess.stopping.values()) cancel?.();
  sess.stopping.clear();
  setDictation(endDictation(lifecycleOf(useDictation.getState())).state, IDLE_FIELDS);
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
    stopping: new Map(),
    off: () => offTarget(),
  };
  const offTarget = watchTarget(target, () => {
    if (session === next && targetRegistration(target) !== registration) end(next);
  });
  session = next;
  return next;
}

export const useDictation = create<DictationState>((set, get) => ({
  ...createDictationLifecycle(),
  rms: 0,
  recent: [],
  working: 0,
  polishing: false,
  buffer: '',
  canUndo: false,

  async start(explicit, deps) {
    if (deps) speechDeps = deps;
    const cur = session;
    const destination = explicit ?? cur?.target ?? resolveActiveDictationTarget();
    const registration = destination && targetRegistration(destination);
    if (!destination || !registration) {
      if (!cur) {
        const next = failDictationTarget(lifecycleOf(get()));
        setDictation(next.state, { ...IDLE_FIELDS, error: aiErrorText(new AiError('no_target', 'no_target')) });
      }
      return;
    }
    if (cur) {
      const same = !explicit || (explicit.kind === cur.target.kind && explicit.id === cur.target.id);
      if (same) return get().resume();
      const switching = beginDictationSwitch(lifecycleOf(get()));
      if (!switching.transitioned && get().phase !== 'switching') return;
      const token = Symbol();
      cur.switching = token;
      if (switching.transitioned) setDictation(switching.state, { rms: 0 });
      // Stop active capture cleanly without auto-inserting into the old target.
      const rec = recording;
      recording = undefined;
      stopTimers();
      if (rec?.session) {
        void stopRecording(cur, rec, rec.session);
      } else if (rec) {
        rec.abort.abort();
      }
      while (cur.stopping.size > 0) {
        await Promise.all([...cur.stopping.keys()]);
        if (session !== cur || cur.switching !== token) return;
      }
      await cur.chain;
      if (session !== cur || cur.switching !== token) return;
      cur.switching = undefined;
      if (targetRegistration(destination) !== registration) {
        const paused = pauseDictation(lifecycleOf(get()));
        if (paused.transitioned) setDictation(paused.state, { rms: 0 });
        return;
      }
      const pendingBuffer = get().buffer;
      if (pendingBuffer.trim()) {
        const target = destination;
        const keptSteps = cur.steps.filter((st) => st.at.kind === 'terminal');
        cancelRecording();
        const nextSess = begin(target, registration, [...cur.raws], keptSteps);
        polishAbort?.abort();
        polishAbort = undefined;
        setDictation(pauseDictation(lifecycleOf(get())).state, {
          target,
          registration,
          rms: 0,
          error: undefined,
          polishing: false,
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
    await listen(false, { ...IDLE_FIELDS, target: destination, registration });
  },

  async pause() {
    const sess = session;
    const rec = recording;
    if (!sess || !rec) return;
    if (!rec.session) {
      // Still connecting: abort startup immediately.
      const paused = pauseDictation(lifecycleOf(get()));
      if (!paused.transitioned) return;
      recording = undefined;
      stopTimers();
      rec.abort.abort();
      setDictation(paused.state, { rms: 0 });
      return;
    }
    const flushing = beginDictationFlush(lifecycleOf(get()));
    if (!flushing.transitioned) return;
    recording = undefined;
    stopTimers();
    setDictation(flushing.state, { rms: 0 });
    await stopRecording(sess, rec, rec.session);
    if (session === sess && get().phase === 'flushing') {
      const paused = pauseDictation(lifecycleOf(get()));
      if (paused.transitioned) setDictation(paused.state, { rms: 0 });
    }
  },

  async resume() {
    await listen();
  },

  async toggle() {
    if (isDictationLive(get().phase)) await get().pause();
    else if (session) await get().resume();
    else await get().start();
  },

  async finish() {
    const sess = session;
    if (!sess) {
      setDictation(endDictation(lifecycleOf(get())).state, IDLE_FIELDS);
      return;
    }
    if (sess.ending) return sess.ending;
    let resolveEnding!: () => void;
    const ending = new Promise<void>((r) => {
      resolveEnding = r;
    });
    sess.ending = ending;
    sess.switching = undefined;
    const next = beginDictationEnd(lifecycleOf(get()));
    if (next.transitioned) setDictation(next.state, { rms: 0 });
    const rec = recording;
    recording = undefined;
    stopTimers();
    if (rec?.session) {
      void stopRecording(sess, rec, rec.session);
    } else if (rec) {
      rec.abort.abort();
    }
    void (async () => {
      try {
        while (sess.stopping.size > 0) {
          await Promise.all([...sess.stopping.keys()]);
        }
        await sess.chain;
        if (session !== sess) return;
        if (sess.target.kind === 'terminal') get().insertBuffer();
        end(sess);
      } finally {
        resolveEnding();
      }
    })();
    return ending;
  },

  cancel() {
    if (session) end(session);
    else setDictation(endDictation(lifecycleOf(get())).state, IDLE_FIELDS);
  },

  restore(target, text) {
    if (!text.trim()) return;
    const next = restoreDictationPaused(lifecycleOf(get()));
    if (!next.transitioned) return;
    const registration = targetRegistration(target);
    if (!registration) return;
    begin(target, registration);
    setDictation(next.state, { ...IDLE_FIELDS, target, registration, buffer: text });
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
