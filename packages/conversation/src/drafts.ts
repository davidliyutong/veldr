// @state composer-drafts | Client and source | hub removal | restore eligible text and file references | expire retained drafts or remove the matching scope | Unsent user edits
// @state-input client-scope | Forget only entries for the removed account and hub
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
import { APP_SLUG, storage } from '@workspace/client-core/brand';
import { browserStorage } from '@workspace/client-core/preferences';
import { inClientScope, onForgetClientScope } from '@workspace/client-core/clientScope';
import { MAX_ATTACHMENTS, MAX_FILE_ATTACHMENTS, type Attachment } from './attach';
import type { ChatSource, FileSuggestion } from './source';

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

type Receipt = { readonly machine?: string; readonly clientId: string };
type Attempt = Receipt & { readonly status: 'pending'; readonly retry: boolean };
type Uncertain = Receipt & { readonly status: 'unsure' };
type Submission = Attempt | Uncertain | (Receipt & { readonly status: 'accepted' });

// A pane replacement retains the revision's receipt. Only an explicit
// hand-off can extend a pending revision without replacing the user's edits.
class DraftDelivery {
  // Windows share revision identity, never a pending command or its retry id.
  revision?: string;
  private submission?: Submission;
  private readonly listeners = new Set<() => void>();
  constructor(private readonly appendedTo?: DraftDelivery) {}
  snapshot = () => this.submission;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(submission?: Submission) {
    this.submission = submission;
    for (const listener of this.listeners) listener();
  }
  begin(machine?: string): Attempt | undefined {
    const old = this.submission?.machine === machine ? this.submission : undefined;
    if (old && old.status !== 'unsure') return;
    const attempt: Attempt = { machine, clientId: old?.clientId ?? newClientId(), status: 'pending', retry: !!old };
    this.publish(attempt);
    return attempt;
  }
  reject(attempt: Attempt, unsure: boolean) {
    if (this.submission !== attempt) return;
    // A definite refusal on retry says nothing about the original send.
    this.publish(unsure || attempt.retry ? { machine: attempt.machine, clientId: attempt.clientId, status: 'unsure' } : undefined);
  }
  accept(attempt: Attempt | Uncertain): boolean {
    if (this.submission !== attempt) return false;
    this.publish({ machine: attempt.machine, clientId: attempt.clientId, status: 'accepted' });
    return true;
  }
  extend() {
    return new DraftDelivery(this.submission?.status === 'pending' ? this : (this.appendedTo ?? this));
  }
  follows(original: DraftDelivery) {
    return this === original || this.appendedTo === original;
  }
}
const deliveries = new WeakMap<ComposerDraft, DraftDelivery>();
export function deliveryOf(draft: ComposerDraft) {
  let delivery = deliveries.get(draft);
  if (!delivery) {
    delivery = new DraftDelivery();
    deliveries.set(draft, delivery);
  }
  return delivery;
}

function revision(draft: ComposerDraft | undefined) {
  return draft ? (deliveryOf(draft).revision ??= newClientId()) : null;
}

function copyDraft(d: ComposerDraft, includeImages: boolean): ComposerDraft {
  return {
    text: d.text,
    attachments: includeImages ? d.attachments.map((a) => ({ ...a })) : [],
    attachedFiles: d.attachedFiles.map((f) => ({ ...f })),
    mentions: d.mentions.map((m) => ({ ...m })),
  };
}

function cloneDraft(d: ComposerDraft): ComposerDraft {
  const copy = copyDraft(d, true);
  deliveries.set(copy, deliveryOf(d));
  return copy;
}

const draftAttachmentBytes = (d: ComposerDraft): number => d.attachments.reduce((n, a) => n + a.data.length, 0);

type DraftSource = Pick<ChatSource, 'id'>;
const drafts = new WeakMap<DraftSource, ComposerDraft>();
const namedDrafts = new Map<string, ComposerDraft>();
// An image can finish after its pane closes. A send or pairing removal
// retires its token even if no draft existed when the read began.
const sourceReads = new WeakMap<ChatSource, symbol>();
const namedReads = new Map<string, symbol>();
/** The most drafts kept by name, and the total base64 attachment bytes kept
 * across them so background drafts stay bounded in memory. */
const MAX_DRAFTS = 200;
const MAX_DRAFT_ATTACHMENT_BYTES = 64 << 20;

const DRAFT_BROADCAST_MS = 250;
type Revision = string | null;
const broadcasts = new Map<string, { base: Revision; timer: ReturnType<typeof setTimeout> }>();

type DraftChange = { kind: 'clear' } | { kind: 'edit' | 'reply'; draft: ComposerDraft; preserveImages: boolean };
type DraftListener = (change: DraftChange) => void;
const draftListeners = new Map<string, Set<DraftListener>>();

function notifyDraft(id: string, draft: ComposerDraft, kind: 'edit' | 'reply', preserveImages: boolean) {
  const listeners = draftListeners.get(id);
  if (!listeners) return;
  const empty = isEmptyDraft(draft);
  for (const fn of [...listeners]) {
    fn(empty ? { kind: 'clear' } : { kind, draft: cloneDraft(draft), preserveImages });
  }
}

type DraftWireMsg =
  | {
      type: 'draft';
      id: string;
      draft: ComposerDraft | null;
      revision?: Revision;
      base?: Revision;
      reply?: boolean;
      omitAttachments?: boolean;
    }
  | { type: 'need'; id: string };

let draftBc: BroadcastChannel | undefined;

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
  revision?: string;
}

let hydrated = false;
/** Named drafts this page changed since it last wrote the kept ones. */
const keptDirty = new Map<string, Revision>();
let keptTimer: ReturnType<typeof setTimeout> | undefined;

const keptChars = (k: KeptDraft): number =>
  k.text.length + [...k.files, ...k.mentions].reduce((n, f) => n + f.path.length + f.label.length, 0);

type Snapshot = { kind: 'complete'; rows: Map<string, KeptDraft>; area: Storage } | { kind: 'partial'; rows: Map<string, KeptDraft> };
const keptKey = `${APP_SLUG}.${KEPT_KEY}`;
const storedRevision = (k: KeptDraft) => k.revision ?? String(k.at);

function validKept(v: Partial<KeptDraft> | null): v is KeptDraft {
  return (
    !!v &&
    typeof v.text === 'string' &&
    Number.isSafeInteger(v.at) &&
    (v.revision === undefined || (typeof v.revision === 'string' && !!v.revision)) &&
    Object.keys(v).every((key) => ['text', 'at', 'files', 'mentions', 'revision'].includes(key)) &&
    Array.isArray(v.files) &&
    v.files.every(sanitizeFile) &&
    Array.isArray(v.mentions) &&
    v.mentions.every(sanitizeFile)
  );
}

/** An unreadable list can supply known drafts but cannot authorize rewriting it. */
function readKept(): Snapshot {
  const rows = new Map<string, KeptDraft>();
  const partial: Snapshot = { kind: 'partial', rows };
  const area = browserStorage();
  if (!area) return partial;
  try {
    const parsed: unknown = JSON.parse(area.getItem(keptKey) ?? '[]');
    if (!Array.isArray(parsed)) return partial;
    for (const entry of parsed.slice(-MAX_KEPT_DRAFTS)) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || !validKept(entry[1])) continue;
      rows.set(entry[0], entry[1]);
    }
    const complete = rows.size === parsed.length;
    const now = Date.now();
    for (const [id, k] of rows) if (now - k.at >= DRAFT_RETENTION_MS) rows.delete(id);
    return complete ? { kind: 'complete', area, rows } : partial;
  } catch {
    return partial;
  }
}

function writeKept(area: Storage, kept: Map<string, KeptDraft>) {
  let chars = 0;
  for (const k of kept.values()) chars += keptChars(k);
  while (kept.size > MAX_KEPT_DRAFTS || (kept.size > 0 && chars > MAX_KEPT_CHARS)) {
    const oldest = kept.keys().next().value!;
    chars -= keptChars(kept.get(oldest)!);
    kept.delete(oldest);
  }
  try {
    if (kept.size === 0) area.removeItem(keptKey);
    else area.setItem(keptKey, JSON.stringify([...kept]));
    keptDirty.clear();
  } catch {
    // Retry the same edits against a fresh document on the next edit or pagehide.
  }
}

function flushKept() {
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  if (!keptDirty.size) return;
  const snapshot = readKept();
  if (snapshot.kind === 'partial') return;
  const { rows, area } = snapshot;
  const now = Date.now();
  for (const [id, base] of keptDirty) {
    const saved = rows.get(id);
    // A reply can arrive after a peer persisted a replacement but before its broadcast.
    if (saved && storedRevision(saved) !== base) continue;
    rows.delete(id);
    const d = namedDrafts.get(id);
    if (!d || (!d.text && !d.attachedFiles.length && !d.mentions.length)) continue;
    const k: KeptDraft = { text: d.text, files: d.attachedFiles, mentions: d.mentions, at: now, revision: revision(d)! };
    if (keptChars(k) <= MAX_KEPT_DRAFT_CHARS) rows.set(id, k);
  }
  writeKept(area, rows);
}

/** A burst of edits replaces the same original row. A send flushes immediately. */
function markKept(id: string, base: Revision, immediate: boolean) {
  if (!keptDirty.has(id)) keptDirty.set(id, base);
  while (keptDirty.size > MAX_DRAFTS) keptDirty.delete(keptDirty.keys().next().value!);
  if (immediate) flushKept();
  else if (keptTimer === undefined) keptTimer = setTimeout(flushKept, KEPT_WRITE_MS);
}

/** Loads the kept drafts once, under what this page holds already. */
function hydrateKept() {
  if (hydrated) return;
  hydrated = true;
  for (const [id, k] of readKept().rows) {
    if (namedDrafts.has(id) || keptDirty.has(id)) continue;
    const draft = { text: k.text, attachments: [], attachedFiles: k.files.slice(0, MAX_FILE_ATTACHMENTS), mentions: k.mentions };
    deliveryOf(draft).revision = storedRevision(k);
    namedDrafts.set(id, draft);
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
  if (typeof f.path !== 'string' || typeof f.label !== 'string' || (f.isDir !== undefined && typeof f.isDir !== 'boolean'))
    return undefined;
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

function getDraftChannel() {
  hydrateKept();
  if (!draftBc && typeof BroadcastChannel !== 'undefined') {
    try {
      draftBc = new BroadcastChannel(`${APP_SLUG}:composer-drafts`);
      draftBc.onmessage = (ev: MessageEvent<unknown>) => receiveDraft(ev.data);
    } catch {
      // Storage still works if channels are unavailable.
    }
  }
  return draftBc;
}

function broadcastDraft(msg: DraftWireMsg) {
  try {
    getDraftChannel()?.postMessage(msg);
  } catch {
    // The channel may have closed.
  }
}

function publishDraft(id: string, change: { reply: true } | { base: Revision }) {
  const draft = namedDrafts.get(id);
  if ('reply' in change && (!draft || isEmptyDraft(draft))) return;
  // Keep multi-megabyte image data in its own window.
  broadcastDraft({
    type: 'draft',
    id,
    ...change,
    revision: revision(draft),
    draft: draft ? copyDraft(draft, false) : null,
    omitAttachments: true,
  });
}

function receiveDraft(value: unknown) {
  const msg = value as Partial<DraftWireMsg> | null;
  if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string' || !msg.id) return;
  const { id } = msg;
  if (msg.type === 'need') return publishDraft(id, { reply: true });
  if (msg.type !== 'draft') return;
  const existing = namedDrafts.get(id);
  const reply = msg.reply === true;
  if (existing && (reply || msg.base !== revision(existing))) return;
  if (!existing && (msg.draft === null || keptDirty.has(id))) return;

  const next = msg.draft === null ? emptyDraft() : sanitizeDraft(msg.draft);
  if (!next) return;
  const preserveImages = msg.omitAttachments === true || msg.draft === null;
  if (preserveImages && existing) next.attachments = existing.attachments;
  if (typeof msg.revision === 'string' && msg.revision) deliveryOf(next).revision = msg.revision;
  cancelBroadcast(id);
  storeNamedDraft(id, next);
  if (!preserveImages && isEmptyDraft(next)) namedReads.delete(id);
  notifyDraft(id, next, reply ? 'reply' : 'edit', preserveImages);
}

function cancelBroadcast(id: string) {
  const pending = broadcasts.get(id);
  if (pending) clearTimeout(pending.timer);
  broadcasts.delete(id);
  return pending;
}

function editNamedDraft(id: string, draft: ComposerDraft, sync = true) {
  const pending = cancelBroadcast(id);
  const empty = isEmptyDraft(draft);
  const previous = revision(namedDrafts.get(id));
  const base = pending && !empty ? pending.base : previous;
  storeNamedDraft(id, draft);
  markKept(id, previous, empty);
  if (!sync) return;
  const publish = () => {
    broadcasts.delete(id);
    publishDraft(id, { base });
  };
  if (empty) publish();
  else broadcasts.set(id, { base, timer: setTimeout(publish, DRAFT_BROADCAST_MS) });
}

export function subscribeDraft(id: string, fn: DraftListener): () => void {
  getDraftChannel();
  let set = draftListeners.get(id);
  if (!set) {
    set = new Set();
    draftListeners.set(id, set);
  }
  set.add(fn);
  if (!namedDrafts.has(id)) broadcastDraft({ type: 'need', id });
  return () => {
    set.delete(fn);
    if (set.size === 0) draftListeners.delete(id);
  };
}

function retireDraft(id: string) {
  namedDrafts.delete(id);
  keptDirty.delete(id);
  cancelBroadcast(id);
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
    retireDraft(oldestKey);
    if (evicted) totalBytes -= draftAttachmentBytes(evicted);
  }
}

export function captureImageRead(source: ChatSource) {
  const id = source.id;
  if (!id) {
    const token = sourceReads.get(source);
    return () => sourceReads.get(source) === token;
  }
  const token = namedReads.get(id) ?? Symbol();
  namedReads.set(id, token);
  if (namedReads.size > MAX_DRAFTS * 2) namedReads.delete(namedReads.keys().next().value!);
  return () => namedReads.get(id) === token;
}

export function draftOf(s: DraftSource): ComposerDraft {
  if (s.id) hydrateKept();
  const d = s.id ? namedDrafts.get(s.id) : drafts.get(s);
  return d ? cloneDraft(d) : emptyDraft();
}

export function keepDraft(s: DraftSource, draft: ComposerDraft, sync = true) {
  if (!s.id) {
    if (isEmptyDraft(draft)) drafts.delete(s);
    else drafts.set(s, cloneDraft(draft));
    return;
  }
  hydrateKept();
  editNamedDraft(s.id, draft, sync);
}

// A receipt consumes only the revision it sent and explicit additions to
// that revision. Retyping the same text in a replacement pane is a new edit.
export function acknowledgeDraft(source: ChatSource, current: ComposerDraft, sent: ComposerDraft): ComposerDraft | undefined {
  const delivery = deliveryOf(current);
  if (!delivery.follows(deliveryOf(sent)) || !current.text.startsWith(sent.text)) return;
  const latest = source.id ? namedDrafts.get(source.id) : drafts.get(source);
  if (latest && deliveryOf(latest) !== delivery) return;
  const next: ComposerDraft = {
    text: current.text.slice(sent.text.length).replace(/^\n{1,2}/, ''),
    attachments: current.attachments.filter((a) => !sent.attachments.some((b) => a.id === b.id)),
    attachedFiles: current.attachedFiles.filter((a) => !sent.attachedFiles.some((b) => a.path === b.path)),
    mentions: current.mentions.filter((a) => !sent.mentions.some((b) => a.path === b.path)),
  };
  if (source.id) namedReads.delete(source.id);
  else sourceReads.set(source, Symbol());
  keepDraft(source, next);
  return next;
}

/** What is handed to a composer's draft from elsewhere (Hand to Agent,
 * docs/features/07-agent-native-workflow.md): text after the draft's own
 * (a blank line between), and file chips beside its own. */
export interface DraftAddition {
  text?: string;
  files?: readonly FileSuggestion[];
}

export function appendDraftText(current: string, extra: string): string {
  if (!extra || !current) return current || extra;
  const gap = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  return current + gap + extra;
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
  const text = appendDraftText(cur.text, extra);
  const files = [...cur.attachedFiles];
  for (const f of add.files ?? []) {
    if (files.length >= MAX_FILE_ATTACHMENTS) break;
    if (!files.some((x) => x.path === f.path))
      files.push(f.isDir ? { path: f.path, label: f.label, isDir: true } : { path: f.path, label: f.label });
  }
  if (text === cur.text && files.length === cur.attachedFiles.length) return;
  const next: ComposerDraft = { ...cur, text, attachedFiles: files };
  // Only an explicit hand-off can extend a pending send. Retyping the
  // same prefix is a new draft and must survive the earlier receipt.
  deliveries.set(next, deliveryOf(cur).extend());
  editNamedDraft(id, next);
  notifyDraft(id, next, 'edit', true);
}

// The drafts of a scope's chats and terminals (their sources' ids are in
// the client's scope) go with it.
onForgetClientScope((scope) => {
  for (const id of namedReads.keys()) if (inClientScope(id, scope)) namedReads.delete(id);
  for (const id of namedDrafts.keys()) if (inClientScope(id, scope)) retireDraft(id);
  const kept = readKept();
  for (const [id, k] of kept.rows) if (inClientScope(id, scope)) markKept(id, storedRevision(k), false);
  flushKept();
});

/** Writes the named drafts changed here into the browser's storage now
 * (for tests; the page writes them shortly after an edit and as it goes). */
export function flushKeptDrafts() {
  flushKept();
}

/** Clears cached named drafts, the kept ones too (for tests). */
export function clearDrafts() {
  for (const id of broadcasts.keys()) cancelBroadcast(id);
  namedDrafts.clear();
  namedReads.clear();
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
