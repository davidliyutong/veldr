// Composer draft persistence (per-source and cross-window BroadcastChannel sync),
// textarea auto-sizing, and path/id helpers.
import { APP_SLUG } from '../../brand';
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
  if (empty) namedDrafts.delete(s.id);
  else storeNamedDraft(s.id, draft);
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

// The drafts of a scope's chats and terminals (their sources' ids are in
// the client's scope) go with it.
onForgetClientScope((scope) => {
  for (const id of [...namedDrafts.keys()]) {
    if (!inClientScope(id, scope)) continue;
    namedDrafts.delete(id);
    namedClearGen.delete(id);
    const timer = draftBroadcastTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    draftBroadcastTimers.delete(id);
  }
});

/** Clears cached named drafts (for tests). */
export function clearDrafts() {
  for (const timer of draftBroadcastTimers.values()) clearTimeout(timer);
  draftBroadcastTimers.clear();
  namedDrafts.clear();
  namedClearGen.clear();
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
