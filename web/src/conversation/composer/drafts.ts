// Composer draft persistence (per-source and cross-window BroadcastChannel sync),
// textarea auto-sizing, and path/id helpers.
//
// A named draft (a chat's, a Send to Terminal bar's) is also kept in the
// browser's storage, so that unsent text outlives a reload, a restart and a
// phone that put the app away: its text, file chips and mentions, never its
// images (multi-megabyte, and read again from where they came is not
// possible). It is bounded (MAX_KEPT_DRAFTS, MAX_KEPT_CHARS, a draft longer
// than MAX_KEPT_DRAFT_CHARS stays in memory only), goes when it is sent or
// emptied and after DRAFT_RETENTION_MS without an edit, and with the
// client's scope (a hub removed on the phone).
import { APP_SLUG, storage } from '../../brand';
import { inClientScope, onForgetClientScope } from '../../lib/clientScope';
import { MAX_ATTACHMENTS, MAX_FILE_ATTACHMENTS, type Attachment } from '../attach';
import type { ChatSource, FileSuggestion } from '../source';

/** The user's unsent draft (text, pasted/picked images, file chips, and inline
 * mentions), keyed by chat (the source's id) or by source: it outlives the
 * view across tab/window switches until it is sent. */
export interface ComposerDraft {
  text: string;
  attachments: Attachment[];
  attachedFiles: FileSuggestion[];
  mentions: FileSuggestion[];
}

export const emptyDraft = (): ComposerDraft => ({ text: '', attachments: [], attachedFiles: [], mentions: [] });

export const isEmptyDraft = (d: ComposerDraft): boolean =>
  !d.text && d.attachments.length === 0 && d.attachedFiles.length === 0 && d.mentions.length === 0;

export const cloneDraft = (d: ComposerDraft): ComposerDraft => ({
  text: d.text,
  attachments: d.attachments.map((a) => ({ ...a })),
  attachedFiles: d.attachedFiles.map((f) => ({ ...f })),
  mentions: d.mentions.map((m) => ({ ...m })),
});

const draftAttachmentBytes = (d: ComposerDraft): number => d.attachments.reduce((n, a) => n + a.data.length, 0);

const drafts = new WeakMap<ChatSource, ComposerDraft>();
const namedDrafts = new Map<string, ComposerDraft>();
/** Generation counters incremented on clear() so in-flight image reads never
 * resurrect attachments after a message was sent. */
const sourceClearGen = new WeakMap<ChatSource, number>();
const namedClearGen = new Map<string, number>();
/** The most drafts kept by name, and the total base64 attachment bytes kept
 * across them so background drafts stay bounded in memory. */
const MAX_DRAFTS = 200;
const MAX_DRAFT_ATTACHMENT_BYTES = 64 << 20;

const wireDraft = (d: ComposerDraft): ComposerDraft => ({
  text: d.text,
  // Omit base64 image payloads from BroadcastChannel draft sync to avoid cloning
  // multi-megabyte strings on every keystroke.
  attachments: [],
  attachedFiles: d.attachedFiles.map((f) => ({ ...f })),
  mentions: d.mentions.map((m) => ({ ...m })),
});

const DRAFT_BROADCAST_MS = 250;
const draftBroadcastTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type DraftListener = (draft: ComposerDraft | null, isReply: boolean, omitAttachments?: boolean) => void;
const draftListeners = new Map<string, Set<DraftListener>>();

export type DraftWireMsg =
  { type: 'draft'; id: string; draft: ComposerDraft | null; reply?: boolean; omitAttachments?: boolean } | { type: 'need'; id: string };

let draftBc: BroadcastChannel | null | undefined;
let draftBcName = '';

/** The browser storage's key of the kept drafts (brand.ts adds the slug). */
const KEPT_KEY = 'composerDrafts';
/** The most drafts kept in the browser's storage, the least recently edited
 * going first. */
export const MAX_KEPT_DRAFTS = 100;
/** The characters of every kept draft together. */
export const MAX_KEPT_CHARS = 500_000;
/** A draft longer than this stays in this page's memory only. */
export const MAX_KEPT_DRAFT_CHARS = 100_000;
/** A kept draft not edited for this long is dropped. */
export const DRAFT_RETENTION_MS = 30 * 24 * 3600_000;
const KEPT_WRITE_MS = 400;

interface KeptDraft {
  text: string;
  files: FileSuggestion[];
  mentions: FileSuggestion[];
  /** When it was last edited (ms). */
  at: number;
}

let hydrated = false;
/** Named drafts this page changed since it last wrote the kept ones. */
const keptDirty = new Set<string>();
let keptTimer: ReturnType<typeof setTimeout> | undefined;

const keptChars = (k: KeptDraft): number =>
  k.text.length + [...k.files, ...k.mentions].reduce((n, f) => n + f.path.length + f.label.length, 0);

/** The kept drafts, oldest edit first, those past retention left out. */
function readKept(): Map<string, KeptDraft> {
  const out = new Map<string, KeptDraft>();
  const raw = storage.get(KEPT_KEY);
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    const now = Date.now();
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0]) continue;
      const v = entry[1] as Partial<KeptDraft> | null;
      if (!v || typeof v !== 'object' || typeof v.text !== 'string' || typeof v.at !== 'number') continue;
      if (!(now - v.at < DRAFT_RETENTION_MS)) continue;
      const files = Array.isArray(v.files) ? v.files.map(sanitizeFile).filter((x): x is FileSuggestion => !!x) : [];
      const mentions = Array.isArray(v.mentions) ? v.mentions.map(sanitizeFile).filter((x): x is FileSuggestion => !!x) : [];
      out.set(entry[0], { text: v.text, files: files.slice(0, MAX_FILE_ATTACHMENTS), mentions, at: v.at });
    }
  } catch {
    // Malformed: nothing is kept.
  }
  return out;
}

function writeKept(kept: Map<string, KeptDraft>) {
  let chars = 0;
  for (const k of kept.values()) chars += keptChars(k);
  while (kept.size > MAX_KEPT_DRAFTS || (kept.size > 0 && chars > MAX_KEPT_CHARS)) {
    const oldest = kept.keys().next().value!;
    chars -= keptChars(kept.get(oldest)!);
    kept.delete(oldest);
  }
  if (kept.size === 0) storage.remove(KEPT_KEY);
  else storage.set(KEPT_KEY, JSON.stringify([...kept.entries()]));
}

/** Writes what this page changed into the kept drafts, read again first so
 * that another window's drafts stay as it wrote them. */
function flushKept() {
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  if (keptDirty.size === 0) return;
  const kept = readKept();
  const now = Date.now();
  for (const id of keptDirty) {
    kept.delete(id);
    const d = namedDrafts.get(id);
    if (!d || (!d.text && d.attachedFiles.length === 0 && d.mentions.length === 0)) continue;
    const k: KeptDraft = { text: d.text, files: d.attachedFiles, mentions: d.mentions, at: now };
    if (keptChars(k) <= MAX_KEPT_DRAFT_CHARS) kept.set(id, k);
  }
  keptDirty.clear();
  writeKept(kept);
}

/** Marks a named draft changed here; an emptied one (sent) is written at
 * once, so that a reload right after sending brings nothing back. */
function markKept(id: string, now: boolean) {
  keptDirty.add(id);
  if (now) flushKept();
  else if (keptTimer === undefined) keptTimer = setTimeout(flushKept, KEPT_WRITE_MS);
}

/** Loads the kept drafts once, under what this page holds already. */
function hydrateKept() {
  if (hydrated) return;
  hydrated = true;
  for (const [id, k] of readKept()) {
    if (namedDrafts.has(id)) continue;
    namedDrafts.set(id, { text: k.text, attachments: [], attachedFiles: k.files, mentions: k.mentions });
  }
  if (typeof window !== 'undefined') window.addEventListener('pagehide', flushKept);
}

function sanitizeAttachment(v: unknown): Attachment | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const a = v as Partial<Attachment>;
  if (
    typeof a.id !== 'string' ||
    typeof a.name !== 'string' ||
    typeof a.mimeType !== 'string' ||
    typeof a.data !== 'string' ||
    typeof a.size !== 'number' ||
    !Number.isFinite(a.size)
  ) {
    return undefined;
  }
  return { id: a.id, name: a.name, mimeType: a.mimeType, data: a.data, size: a.size };
}

function sanitizeFile(v: unknown): FileSuggestion | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const f = v as Partial<FileSuggestion>;
  if (typeof f.path !== 'string' || typeof f.label !== 'string') return undefined;
  return f.isDir ? { path: f.path, label: f.label, isDir: true } : { path: f.path, label: f.label };
}

function sanitizeDraft(v: unknown): ComposerDraft | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const d = v as Partial<ComposerDraft>;
  const text = typeof d.text === 'string' ? d.text : '';
  const attachments = Array.isArray(d.attachments)
    ? d.attachments
        .map(sanitizeAttachment)
        .filter((x): x is Attachment => !!x)
        .slice(0, MAX_ATTACHMENTS)
    : [];
  const attachedFiles = Array.isArray(d.attachedFiles)
    ? d.attachedFiles
        .map(sanitizeFile)
        .filter((x): x is FileSuggestion => !!x)
        .slice(0, MAX_FILE_ATTACHMENTS)
    : [];
  const mentions = Array.isArray(d.mentions) ? d.mentions.map(sanitizeFile).filter((x): x is FileSuggestion => !!x) : [];
  return { text, attachments, attachedFiles, mentions };
}

function getDraftChannel(): BroadcastChannel | null {
  hydrateKept();
  if (typeof BroadcastChannel === 'undefined') return null;
  const name = `${APP_SLUG}:composer-drafts`;
  if (draftBc && draftBcName === name) return draftBc;
  if (draftBc) {
    try {
      draftBc.close();
    } catch {
      // Ignore close errors.
    }
    draftBc = null;
  }
  try {
    const ch = new BroadcastChannel(name);
    ch.onmessage = (ev: MessageEvent<unknown>) => {
      const msg = ev.data as Partial<DraftWireMsg> | null;
      if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string' || !msg.id) return;
      if (msg.type === 'need') {
        const cur = namedDrafts.get(msg.id);
        if (cur && !isEmptyDraft(cur)) {
          try {
            ch.postMessage({
              type: 'draft',
              id: msg.id,
              draft: wireDraft(cur),
              reply: true,
              omitAttachments: true,
            } satisfies DraftWireMsg);
          } catch {
            // Ignore postMessage failures in restricted contexts.
          }
        }
        return;
      }
      if (msg.type === 'draft') {
        const incoming = msg.draft === null ? null : sanitizeDraft(msg.draft);
        if (incoming === undefined) return;
        const isReply = msg.reply === true;
        const omitAttachments = msg.omitAttachments === true;
        const existing = namedDrafts.get(msg.id);
        if (isReply && existing && !isEmptyDraft(existing)) return;
        if (incoming === null) {
          namedDrafts.delete(msg.id);
          bumpNamedClearGen(msg.id);
          const subs = draftListeners.get(msg.id);
          if (subs) for (const fn of subs) fn(null, isReply, false);
          return;
        }
        const merged: ComposerDraft = omitAttachments && existing ? { ...incoming, attachments: existing.attachments } : incoming;
        if (isEmptyDraft(merged)) {
          namedDrafts.delete(msg.id);
          bumpNamedClearGen(msg.id);
        } else {
          storeNamedDraft(msg.id, merged);
        }
        const subs = draftListeners.get(msg.id);
        if (subs) for (const fn of subs) fn(isEmptyDraft(merged) ? null : cloneDraft(merged), isReply, omitAttachments);
      }
    };
    draftBc = ch;
    draftBcName = name;
    return ch;
  } catch {
    draftBc = null;
    return null;
  }
}

export function broadcastDraft(msg: DraftWireMsg) {
  const ch = getDraftChannel();
  if (!ch) return;
  try {
    ch.postMessage(msg);
  } catch {
    // Ignore postMessage errors (e.g. closed channel).
  }
}

function scheduleDraftBroadcast(id: string) {
  const prev = draftBroadcastTimers.get(id);
  if (prev !== undefined) clearTimeout(prev);
  const timer = setTimeout(() => {
    draftBroadcastTimers.delete(id);
    const cur = namedDrafts.get(id);
    if (!cur || isEmptyDraft(cur)) {
      broadcastDraft({ type: 'draft', id, draft: null });
    } else {
      broadcastDraft({ type: 'draft', id, draft: wireDraft(cur), omitAttachments: true });
    }
  }, DRAFT_BROADCAST_MS);
  draftBroadcastTimers.set(id, timer);
}

export function subscribeDraft(id: string, fn: DraftListener): () => void {
  getDraftChannel();
  let set = draftListeners.get(id);
  if (!set) {
    set = new Set();
    draftListeners.set(id, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0) draftListeners.delete(id);
  };
}

function storeNamedDraft(id: string, draft: ComposerDraft) {
  namedDrafts.delete(id);
  if (isEmptyDraft(draft)) return;
  namedDrafts.set(id, cloneDraft(draft));
  let totalBytes = 0;
  for (const d of namedDrafts.values()) totalBytes += draftAttachmentBytes(d);
  while (namedDrafts.size > MAX_DRAFTS || (namedDrafts.size > 1 && totalBytes > MAX_DRAFT_ATTACHMENT_BYTES)) {
    const oldestKey = namedDrafts.keys().next().value!;
    if (oldestKey === id) break;
    const evicted = namedDrafts.get(oldestKey);
    namedDrafts.delete(oldestKey);
    if (evicted) totalBytes -= draftAttachmentBytes(evicted);
  }
}

export function clearGenOf(s: ChatSource): number {
  return (s.id ? namedClearGen.get(s.id) : sourceClearGen.get(s)) ?? 0;
}

function bumpNamedClearGen(id: string) {
  const next = (namedClearGen.get(id) ?? 0) + 1;
  namedClearGen.delete(id);
  namedClearGen.set(id, next);
  if (namedClearGen.size > MAX_DRAFTS * 2) namedClearGen.delete(namedClearGen.keys().next().value!);
}

export function bumpClearGen(s: ChatSource) {
  if (s.id) bumpNamedClearGen(s.id);
  else sourceClearGen.set(s, (sourceClearGen.get(s) ?? 0) + 1);
}

export function draftOf(s: ChatSource): ComposerDraft {
  if (s.id) hydrateKept();
  const d = s.id ? namedDrafts.get(s.id) : drafts.get(s);
  return d ? cloneDraft(d) : emptyDraft();
}

export function keepDraft(s: ChatSource, draft: ComposerDraft, sync = true) {
  const empty = isEmptyDraft(draft);
  if (!s.id) {
    if (empty) drafts.delete(s);
    else drafts.set(s, cloneDraft(draft));
    return;
  }
  hydrateKept();
  if (empty) namedDrafts.delete(s.id);
  else storeNamedDraft(s.id, draft);
  markKept(s.id, empty);
  if (!sync) return;
  if (empty) {
    const pendingTimer = draftBroadcastTimers.get(s.id);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      draftBroadcastTimers.delete(s.id);
    }
    broadcastDraft({ type: 'draft', id: s.id, draft: null });
  } else {
    scheduleDraftBroadcast(s.id);
  }
}

/** What is handed to a composer's draft from elsewhere (Hand to Agent,
 * docs/features/07-agent-native-workflow.md): text after the draft's own
 * (a blank line between), and file chips beside its own. */
export interface DraftAddition {
  text?: string;
  files?: readonly FileSuggestion[];
}

/** Adds to the named draft id, unsent, whether or not a composer shows it:
 * one that does takes it at once (its listeners, as from another window),
 * the others when they open it; other windows get it as any change. A file
 * the draft has already is not added twice; past MAX_FILE_ATTACHMENTS the
 * rest are left out, as the composer leaves them. */
export function addToDraft(id: string, add: DraftAddition): void {
  if (!id) return;
  hydrateKept();
  const cur = namedDrafts.get(id) ?? emptyDraft();
  const extra = add.text?.trim() ? add.text : '';
  const text = !extra
    ? cur.text
    : !cur.text
      ? extra
      : `${cur.text}${cur.text.endsWith('\n\n') ? '' : cur.text.endsWith('\n') ? '\n' : '\n\n'}${extra}`;
  const files = [...cur.attachedFiles];
  for (const f of add.files ?? []) {
    if (files.length >= MAX_FILE_ATTACHMENTS) break;
    if (!files.some((x) => x.path === f.path))
      files.push(f.isDir ? { path: f.path, label: f.label, isDir: true } : { path: f.path, label: f.label });
  }
  const next: ComposerDraft = { ...cur, text, attachedFiles: files };
  if (isEmptyDraft(next)) return;
  storeNamedDraft(id, next);
  markKept(id, false);
  const subs = draftListeners.get(id);
  // As a change from another window that leaves the images where they are.
  if (subs) for (const fn of [...subs]) fn(cloneDraft(next), false, true);
  scheduleDraftBroadcast(id);
}

// The drafts of a scope's chats and terminals (their sources' ids are in
// the client's scope) go with it.
onForgetClientScope((scope) => {
  for (const id of [...namedDrafts.keys()]) {
    if (!inClientScope(id, scope)) continue;
    namedDrafts.delete(id);
    namedClearGen.delete(id);
    keptDirty.delete(id);
    const timer = draftBroadcastTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    draftBroadcastTimers.delete(id);
  }
  const kept = readKept();
  let changed = false;
  for (const id of [...kept.keys()]) if (inClientScope(id, scope)) changed = kept.delete(id) || changed;
  if (changed) writeKept(kept);
});

/** Writes the named drafts changed here into the browser's storage now
 * (for tests; the page writes them shortly after an edit and as it goes). */
export function flushKeptDrafts() {
  flushKept();
}

/** Clears cached named drafts, the kept ones too (for tests). */
export function clearDrafts() {
  for (const timer of draftBroadcastTimers.values()) clearTimeout(timer);
  draftBroadcastTimers.clear();
  namedDrafts.clear();
  namedClearGen.clear();
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  keptDirty.clear();
  storage.remove(KEPT_KEY);
  if (typeof window !== 'undefined') window.removeEventListener('pagehide', flushKept);
  hydrated = false;
  if (draftBc) {
    try {
      draftBc.close();
    } catch {
      // Ignore close errors.
    }
    draftBc = undefined;
    draftBcName = '';
  }
}

interface TextareaMetrics {
  borderExtra: number;
  maxHeight: number;
}
const textareaMetrics = new WeakMap<HTMLTextAreaElement, TextareaMetrics>();

export function invalidateTextareaMetrics(el: HTMLTextAreaElement) {
  textareaMetrics.delete(el);
}

function readTextareaMetrics(el: HTMLTextAreaElement): TextareaMetrics {
  let m = textareaMetrics.get(el);
  if (!m) {
    const cs = getComputedStyle(el);
    const bt = parseFloat(cs.borderTopWidth) || 0;
    const bb = parseFloat(cs.borderBottomWidth) || 0;
    const maxH = parseFloat(cs.maxHeight);
    m = { borderExtra: bt + bb, maxHeight: Number.isFinite(maxH) ? maxH : Infinity };
    textareaMetrics.set(el, m);
  }
  return m;
}

/** CSS pixels a field of more than one row gets beyond its measured text:
 * scrollHeight is in whole pixels, so a height of it alone can be a fraction
 * of a pixel short of the text, which then scrolls (and with a classic
 * scrollbar, wraps narrower). */
export const GROW_SLACK_PX = 1;

/** Sizes a textarea to fit its text up to its CSS max-height with cached box
 * metrics and one read between its writes (no getComputedStyle or scrollTop
 * round trips per keystroke). It is measured at its natural one-row height
 * with its overflow hidden, so no scrollbar narrows what is measured; text
 * that one row holds keeps that height, taller text gets its measured height
 * and GROW_SLACK_PX; it scrolls only past the max-height. */
export function grow(el: HTMLTextAreaElement | null) {
  if (!el) return;
  const metrics = readTextareaMetrics(el);
  el.style.overflowY = 'hidden';
  el.style.height = 'auto';
  const scrollH = el.scrollHeight;
  if (scrollH <= 0 || scrollH <= el.clientHeight) return;
  const needed = Math.ceil(scrollH + metrics.borderExtra) + GROW_SLACK_PX;
  el.style.height = `${Math.min(needed, metrics.maxHeight)}px`;
  if (needed > metrics.maxHeight) el.style.overflowY = 'auto';
}

/** A new id of a message, the page's (Command.clientId). */
export function newClientId(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

export function baseNameOf(p: string): string {
  const clean = p.replace(/\/+$/, '');
  const i = clean.lastIndexOf('/');
  return i >= 0 ? clean.slice(i + 1) : clean;
}

export function parentDirOf(label: string, fullPath: string): string | undefined {
  const clean = label.replace(/\/+$/, '');
  const i = clean.lastIndexOf('/');
  if (i > 0) return clean.slice(0, i);
  return fullPath !== label ? fullPath : undefined;
}
