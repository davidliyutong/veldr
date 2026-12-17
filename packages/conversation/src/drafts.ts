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
import { APP_SLUG } from '@workspace/client-core/brand';
import { browserStorage } from '@workspace/client-core/preferences';
import { clientScope, inClientScope, onForgetClientScope } from '@workspace/client-core/clientScope';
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

/** Why a named draft's edits remain in memory only instead of browser storage. */
export type DraftUnsavedReason = 'storageUnavailable' | 'quotaExceeded' | 'corruptedStorage' | 'tooLarge';

/** A competing version of the same named draft seen from another window or browser storage. */
export interface RemoteDraftSnapshot {
  readonly draft: ComposerDraft;
  readonly revision: string;
  readonly source: 'window' | 'storage';
  readonly at: number;
}

/** Mutually exclusive persistence and cross-window sync phases of a named draft. */
export type DraftSyncState =
  | { readonly kind: 'saved' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'unsaved'; readonly reason: DraftUnsavedReason }
  | { readonly kind: 'conflict'; readonly remote: RemoteDraftSnapshot; readonly storageRemoved?: boolean };

const SAVED_SYNC_STATE: DraftSyncState = { kind: 'saved' };
const SAVING_SYNC_STATE: DraftSyncState = { kind: 'saving' };

type DraftSyncEvent =
  | { readonly type: 'editQueued' }
  | { readonly type: 'persisted' }
  | { readonly type: 'saveFailed'; readonly reason: DraftUnsavedReason }
  | { readonly type: 'conflictDetected'; readonly remote: RemoteDraftSnapshot }
  | { readonly type: 'storageRemoved' }
  | { readonly type: 'cleared' };

type Receipt = { readonly machine?: string; readonly clientId: string; readonly readSeq: number };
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
  constructor(
    private readonly appendedTo?: DraftDelivery,
    private readonly appendedFiles?: ReadonlySet<string>,
  ) {}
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
    const attempt: Attempt = {
      machine,
      clientId: old?.clientId ?? newClientId(),
      readSeq: old?.readSeq ?? readSeq,
      status: 'pending',
      retry: !!old,
    };
    this.publish(attempt);
    return attempt;
  }
  reject(attempt: Attempt, unsure: boolean) {
    if (this.submission !== attempt) return;
    // A definite refusal on retry says nothing about the original send.
    this.publish(
      unsure || attempt.retry
        ? { machine: attempt.machine, clientId: attempt.clientId, readSeq: attempt.readSeq, status: 'unsure' }
        : undefined,
    );
  }
  accept(attempt: Attempt | Uncertain): boolean {
    if (this.submission !== attempt) return false;
    this.publish({ machine: attempt.machine, clientId: attempt.clientId, readSeq: attempt.readSeq, status: 'accepted' });
    return true;
  }
  submittedReadSeq() {
    return this.submission?.readSeq;
  }
  hasPending() {
    return this.submission?.status === 'pending' || this.appendedTo?.snapshot()?.status === 'pending';
  }
  wasAppendedFile(path: string) {
    return this.appendedFiles?.has(path) === true;
  }
  extend(addedFiles?: readonly string[]) {
    const pending =
      this.submission?.status === 'pending' ? this : this.appendedTo?.snapshot()?.status === 'pending' ? this.appendedTo : undefined;
    if (!pending) return new DraftDelivery();
    const files =
      addedFiles?.length || this.appendedFiles?.size ? new Set([...(this.appendedFiles ?? []), ...(addedFiles ?? [])]) : undefined;
    return new DraftDelivery(pending, files);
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

/** Keeps only inline mentions still referenced in `draft.text`, deduplicated by path,
 * so `isEmptyDraft`, storage, sync, and `promptContent` agree on one meaning. */
export function normalizeDraft(draft: ComposerDraft): ComposerDraft {
  if (draft.mentions.length === 0) return draft;
  const seen = new Set<string>();
  const kept: FileSuggestion[] = [];
  for (const m of draft.mentions) {
    if (seen.has(m.path) || !draft.text.includes(`@${m.label}`)) continue;
    seen.add(m.path);
    kept.push(m);
  }
  if (kept.length === draft.mentions.length) return draft;
  const normalized: ComposerDraft = { ...draft, mentions: kept };
  const existingDelivery = deliveries.get(draft);
  if (existingDelivery) deliveries.set(normalized, existingDelivery);
  return normalized;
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

const hasPersistableDraft = (d: ComposerDraft | undefined): boolean =>
  !!d && (!!d.text || d.attachedFiles.length > 0 || d.mentions.length > 0);

function sameFiles(a: readonly FileSuggestion[], b: readonly FileSuggestion[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.path !== b[i]!.path || a[i]!.label !== b[i]!.label || !!a[i]!.isDir !== !!b[i]!.isDir) return false;
  }
  return true;
}

function samePersistableContent(
  a: Pick<ComposerDraft, 'text' | 'attachedFiles' | 'mentions'>,
  b: { text: string; attachedFiles?: readonly FileSuggestion[]; files?: readonly FileSuggestion[]; mentions: readonly FileSuggestion[] },
): boolean {
  return a.text === b.text && sameFiles(a.attachedFiles, b.attachedFiles ?? b.files ?? []) && sameFiles(a.mentions, b.mentions);
}

function cloneRemote(remote: RemoteDraftSnapshot): RemoteDraftSnapshot {
  return {
    draft: copyDraft(remote.draft, true),
    revision: remote.revision,
    source: remote.source,
    at: remote.at,
  };
}

const draftAttachmentBytes = (d: ComposerDraft): number => d.attachments.reduce((n, a) => n + a.data.length, 0);

type DraftSource = Pick<ChatSource, 'id'>;
const drafts = new WeakMap<DraftSource, ComposerDraft>();
const namedDrafts = new Map<string, ComposerDraft>();
const draftSyncStates = new Map<string, DraftSyncState>();
const syncListeners = new Map<string, Set<() => void>>();
// An async image or mention read can finish after its pane closes or after an
// earlier draft was submitted. Acknowledging a send retires only reads started
// before that send began; pairing removal retires the whole token.
interface DraftReadState {
  readonly token: symbol;
  retiredSeq: number;
}
let readSeq = 0;
const sourceReads = new WeakMap<ChatSource, DraftReadState>();
const namedReads = new Map<string, DraftReadState>();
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

function notifyDraftSync(id: string) {
  const listeners = syncListeners.get(id);
  if (!listeners) return;
  for (const fn of [...listeners]) fn();
}

function sameSyncState(a: DraftSyncState, b: DraftSyncState): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'unsaved' && b.kind === 'unsaved') return a.reason === b.reason;
  if (a.kind === 'conflict' && b.kind === 'conflict') {
    return (
      !!a.storageRemoved === !!b.storageRemoved &&
      a.remote.revision === b.remote.revision &&
      a.remote.source === b.remote.source &&
      samePersistableContent(a.remote.draft, b.remote.draft)
    );
  }
  return true;
}

/** Single centralized transition function for `DraftSyncState`. */
function transitionDraftSync(id: string, event: DraftSyncEvent): DraftSyncState {
  const prev = draftSyncStates.get(id) ?? SAVED_SYNC_STATE;
  let next: DraftSyncState;
  switch (event.type) {
    case 'editQueued':
      next = prev.kind === 'conflict' || prev.kind === 'unsaved' ? prev : SAVING_SYNC_STATE;
      break;
    case 'persisted':
    case 'cleared':
      next = SAVED_SYNC_STATE;
      break;
    case 'saveFailed':
      next = { kind: 'unsaved', reason: event.reason };
      break;
    case 'conflictDetected': {
      const storageRemoved = prev.kind === 'conflict' && prev.storageRemoved && event.remote.source === 'window';
      next = storageRemoved
        ? { kind: 'conflict', remote: cloneRemote(event.remote), storageRemoved: true }
        : { kind: 'conflict', remote: cloneRemote(event.remote) };
      break;
    }
    case 'storageRemoved':
      next = prev.kind === 'conflict' ? { kind: 'conflict', remote: prev.remote, storageRemoved: true } : prev;
      break;
  }
  if (sameSyncState(prev, next)) return prev;
  if (next.kind === 'saved') draftSyncStates.delete(id);
  else draftSyncStates.set(id, next);
  notifyDraftSync(id);
  return next;
}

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
/** Client scopes forgotten in this page (locally or via client-scope
 * BroadcastChannel) so late peer broadcasts or stale local writes cannot
 * recreate a removed hub's drafts. Removed only when this window re-enters the
 * scope. */
const forgottenScopes = new Set<string>();

function syncActiveClientScope() {
  if (forgottenScopes.size === 0) return;
  const active = clientScope();
  if (active) forgottenScopes.delete(active);
}

function isForgottenDraftId(id: string): boolean {
  if (forgottenScopes.size === 0) return false;
  syncActiveClientScope();
  const active = clientScope();
  if (inClientScope(id, active)) return false;
  for (const scope of forgottenScopes) {
    if (inClientScope(id, scope)) return true;
  }
  return false;
}

/** Legacy single-array storage key (migrated once on hydrate, then removed). */
const LEGACY_KEPT_KEY = 'composerDrafts';
/** Per-draft browser storage key prefix (`<slug>.composerDraft.<id>`). */
const KEPT_KEY_PREFIX = `${APP_SLUG}.composerDraft.`;
const legacyKeptKey = `${APP_SLUG}.${LEGACY_KEPT_KEY}`;
const draftStorageKey = (id: string) => `${KEPT_KEY_PREFIX}${id}`;
const draftIdFromStorageKey = (key: string): string | undefined =>
  key.startsWith(KEPT_KEY_PREFIX) && key.length > KEPT_KEY_PREFIX.length ? key.slice(KEPT_KEY_PREFIX.length) : undefined;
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

const MAX_DIRTY_BASES = 64;

interface KeptDirtyEntry {
  /** Causal ancestor revisions this dirty draft descends from; any revision in
   * this chain may be overwritten on flush without triggering a false conflict. */
  bases: Set<Revision>;
  at: number;
  /** True when this window edited the draft; false when queueing a backup flush
   * for an adopted remote broadcast that was not yet observed in storage. */
  local: boolean;
}

interface KeptIndexEntry {
  at: number;
  chars: number;
}

let hydrated = false;
let lastDraftTimestamp = 0;
const nextDraftTimestamp = () => (lastDraftTimestamp = Math.max(Date.now(), lastDraftTimestamp + 1));
/** Named drafts this page needs to persist, mapped to the revision lineage they
 * descend from and whether this window authored the change. */
const keptDirty = new Map<string, KeptDirtyEntry>();
let keptTimer: ReturnType<typeof setTimeout> | undefined;
const keptIndex = new Map<string, KeptIndexEntry>();
let keptIndexChars = 0;
let keptIndexLoaded = false;
let keptIndexStale = false;
let keptIndexAreaLen = -1;

function addDirtyBase(bases: Set<Revision>, base: Revision) {
  if (bases.has(base)) return;
  if (bases.size >= MAX_DIRTY_BASES) {
    // Preserve the initial storage baseline (first entry) and drop the oldest intermediate revision.
    const it = bases.values();
    it.next();
    const second = it.next();
    if (!second.done) bases.delete(second.value);
  }
  bases.add(base);
}

function safeStorageLength(area: Storage): number | null {
  try {
    return area.length;
  } catch {
    return null;
  }
}

function resetKeptIndex() {
  keptIndex.clear();
  keptIndexChars = 0;
  keptIndexLoaded = false;
  keptIndexStale = false;
  keptIndexAreaLen = -1;
}

function setKeptIndexEntry(id: string, at: number, chars: number) {
  const prev = keptIndex.get(id);
  if (prev) keptIndexChars -= prev.chars;
  keptIndex.set(id, { at, chars });
  keptIndexChars += chars;
}

function deleteKeptIndexEntry(id: string) {
  const prev = keptIndex.get(id);
  if (!prev) return;
  keptIndexChars -= prev.chars;
  keptIndex.delete(id);
}

function noteStorageBeforeLocalMutation(area: Storage) {
  if (!keptIndexLoaded || keptIndexStale) return;
  const len = safeStorageLength(area);
  if (len === null || len !== keptIndexAreaLen) keptIndexStale = true;
}

function noteStorageAfterLocalMutation(area: Storage) {
  if (!keptIndexLoaded || keptIndexStale) return;
  const len = safeStorageLength(area);
  if (len === null) keptIndexStale = true;
  else keptIndexAreaLen = len;
}

function hasExpiredIndexedDraft(now: number): boolean {
  for (const entry of keptIndex.values()) {
    if (now - entry.at >= DRAFT_RETENTION_MS) return true;
  }
  return false;
}

const keptChars = (k: KeptDraft): number =>
  k.text.length + [...k.files, ...k.mentions].reduce((n, f) => n + f.path.length + f.label.length, 0);

type KeptEntryRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly row: KeptDraft }
  | { readonly kind: 'expired' }
  | { readonly kind: 'corrupted' }
  | { readonly kind: 'unavailable' };
const storedRevision = (k: KeptDraft) => k.revision ?? String(k.at);

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; message?: unknown; code?: unknown };
  if (e.code === 22 || e.code === 1014) return true;
  if (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
  const text = `${typeof e.name === 'string' ? e.name : ''} ${typeof e.message === 'string' ? e.message : ''}`;
  return /quota/i.test(text);
}

function draftFromKept(k: KeptDraft): ComposerDraft {
  return normalizeDraft({
    text: k.text,
    attachments: [],
    attachedFiles: k.files.slice(0, MAX_FILE_ATTACHMENTS),
    mentions: k.mentions.map((m) => ({ ...m })),
  });
}

function remoteFromKept(k: KeptDraft, source: 'window' | 'storage'): RemoteDraftSnapshot {
  return {
    draft: draftFromKept(k),
    revision: storedRevision(k),
    source,
    at: k.at,
  };
}

function validKept(v: unknown): v is KeptDraft {
  if (!v || typeof v !== 'object') return false;
  const k = v as Partial<KeptDraft>;
  return (
    typeof k.text === 'string' &&
    Number.isSafeInteger(k.at) &&
    (k.revision === undefined || (typeof k.revision === 'string' && !!k.revision)) &&
    Object.keys(k).every((key) => ['text', 'at', 'files', 'mentions', 'revision'].includes(key)) &&
    Array.isArray(k.files) &&
    k.files.every(sanitizeFile) &&
    Array.isArray(k.mentions) &&
    k.mentions.every(sanitizeFile)
  );
}

/** Reads a single draft's key without touching any other chat's entry. */
function readKeptEntry(area: Storage, id: string, now = Date.now()): KeptEntryRead {
  let raw: string | null;
  try {
    raw = area.getItem(draftStorageKey(id));
  } catch {
    return { kind: 'unavailable' };
  }
  if (raw === null) return { kind: 'missing' };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!validKept(parsed)) return { kind: 'corrupted' };
    if (now - parsed.at >= DRAFT_RETENTION_MS) return { kind: 'expired' };
    return { kind: 'present', row: parsed };
  } catch {
    return { kind: 'corrupted' };
  }
}

function listKeptKeys(area: Storage): Array<{ key: string; id: string }> | null {
  const keys: Array<{ key: string; id: string }> = [];
  try {
    const len = area.length;
    for (let i = 0; i < len; i++) {
      const key = area.key(i);
      if (!key) continue;
      const id = draftIdFromStorageKey(key);
      if (id) keys.push({ key, id });
    }
    return keys;
  } catch {
    return null;
  }
}

function storageHoldsRevision(id: string, expectedRev: string | undefined, draft: ComposerDraft): boolean {
  if (!hasPersistableDraft(draft)) return true;
  const area = browserStorage();
  if (!area) return false;
  const read = readKeptEntry(area, id);
  if (read.kind !== 'present') return false;
  return expectedRev ? storedRevision(read.row) === expectedRev : samePersistableContent(draft, read.row);
}

/** Enforces retention, count, and total-character bounds across per-draft keys,
 * evicting oldest updatedAt first while never evicting locally dirty ids.
 * Uses the in-memory index to skip scanning storage when limits cannot be exceeded. */
function enforceKeptLimits(area: Storage, now: number) {
  const areaLen = safeStorageLength(area);
  if (
    keptIndexLoaded &&
    !keptIndexStale &&
    areaLen !== null &&
    areaLen === keptIndexAreaLen &&
    keptIndex.size <= MAX_KEPT_DRAFTS &&
    keptIndexChars <= MAX_KEPT_CHARS &&
    !hasExpiredIndexedDraft(now)
  ) {
    return;
  }
  const keys = listKeptKeys(area);
  if (!keys) {
    keptIndexStale = true;
    return;
  }
  const live: Array<{ id: string; key: string; at: number; chars: number }> = [];
  keptIndex.clear();
  keptIndexChars = 0;
  for (const { id, key } of keys) {
    const read = readKeptEntry(area, id, now);
    if (read.kind === 'expired') {
      if (!keptDirty.has(id)) {
        try {
          area.removeItem(key);
        } catch {
          // Ignore best-effort retention cleanup failure.
        }
      }
      continue;
    }
    if (read.kind !== 'present') continue;
    const chars = keptChars(read.row);
    setKeptIndexEntry(id, read.row.at, chars);
    live.push({ id, key, at: read.row.at, chars });
  }
  if (live.length > MAX_KEPT_DRAFTS || keptIndexChars > MAX_KEPT_CHARS) {
    live.sort((a, b) => a.at - b.at);
    let count = live.length;
    for (const item of live) {
      if (count <= MAX_KEPT_DRAFTS && keptIndexChars <= MAX_KEPT_CHARS) break;
      if (keptDirty.has(item.id)) continue;
      try {
        area.removeItem(item.key);
      } catch {
        continue;
      }
      count--;
      deleteKeptIndexEntry(item.id);
    }
  }
  const finalLen = safeStorageLength(area);
  keptIndexLoaded = finalLen !== null;
  keptIndexStale = finalLen === null;
  keptIndexAreaLen = finalLen ?? -1;
}

function flushKept() {
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  if (!keptDirty.size) return;
  const area = browserStorage();
  if (!area) {
    for (const id of keptDirty.keys()) {
      if (hasPersistableDraft(namedDrafts.get(id))) transitionDraftSync(id, { type: 'saveFailed', reason: 'storageUnavailable' });
    }
    return;
  }
  const now = Date.now();
  let wroteAny = false;

  for (const [id, dirty] of [...keptDirty]) {
    const read = readKeptEntry(area, id, now);
    const d = namedDrafts.get(id);
    const persistable = hasPersistableDraft(d);

    if (read.kind === 'unavailable' || read.kind === 'corrupted') {
      if (persistable) {
        const reason: DraftUnsavedReason = read.kind === 'unavailable' ? 'storageUnavailable' : 'corruptedStorage';
        transitionDraftSync(id, { type: 'saveFailed', reason });
      }
      continue;
    }

    const saved = read.kind === 'present' ? read.row : undefined;
    const key = draftStorageKey(id);

    // Storage already holds the exact persistable content (e.g. sender flushed before our backup write).
    if (saved && persistable && samePersistableContent(d!, saved)) {
      deliveryOf(d!).revision = storedRevision(saved);
      keptDirty.delete(id);
      transitionDraftSync(id, { type: 'persisted' });
      continue;
    }

    // A peer persisted a different revision outside our causal lineage.
    if (saved && !dirty.bases.has(storedRevision(saved))) {
      if (!persistable) {
        // Local draft was emptied/sent; leave the peer's newer stored draft intact.
        keptDirty.delete(id);
        transitionDraftSync(id, { type: 'persisted' });
      } else {
        transitionDraftSync(id, { type: 'conflictDetected', remote: remoteFromKept(saved, 'storage') });
      }
      continue;
    }

    if (!persistable) {
      if (read.kind === 'missing') {
        deleteKeptIndexEntry(id);
        keptDirty.delete(id);
        transitionDraftSync(id, { type: 'persisted' });
        continue;
      }
      try {
        noteStorageBeforeLocalMutation(area);
        area.removeItem(key);
        deleteKeptIndexEntry(id);
        noteStorageAfterLocalMutation(area);
        keptDirty.delete(id);
        transitionDraftSync(id, { type: 'persisted' });
      } catch {
        // Keep dirty so a subsequent flush can remove the stored draft once storage recovers.
      }
      continue;
    }

    const k: KeptDraft = { text: d!.text, files: d!.attachedFiles, mentions: d!.mentions, at: dirty.at, revision: revision(d!)! };
    const chars = keptChars(k);
    if (chars > MAX_KEPT_DRAFT_CHARS) {
      transitionDraftSync(id, { type: 'saveFailed', reason: 'tooLarge' });
      continue;
    }
    try {
      noteStorageBeforeLocalMutation(area);
      area.setItem(key, JSON.stringify(k));
      setKeptIndexEntry(id, k.at, chars);
      noteStorageAfterLocalMutation(area);
      wroteAny = true;
      keptDirty.delete(id);
      transitionDraftSync(id, { type: 'persisted' });
    } catch (err) {
      // Keep dirty entries so manual retry, the next edit, or pagehide can try again.
      const reason: DraftUnsavedReason = isQuotaError(err) ? 'quotaExceeded' : 'storageUnavailable';
      transitionDraftSync(id, { type: 'saveFailed', reason });
    }
  }

  if (wroteAny) enforceKeptLimits(area, now);
}

/** A burst of edits replaces the same original row. A send flushes immediately. */
function markKept(id: string, base: Revision, immediate: boolean, local = true) {
  const existing = keptDirty.get(id);
  const at = nextDraftTimestamp();
  if (!existing) {
    keptDirty.set(id, { bases: new Set([base]), at, local });
  } else {
    addDirtyBase(existing.bases, base);
    existing.at = at;
    if (local) existing.local = true;
  }
  while (keptDirty.size > MAX_DRAFTS) keptDirty.delete(keptDirty.keys().next().value!);
  if (hasPersistableDraft(namedDrafts.get(id))) transitionDraftSync(id, { type: 'editQueued' });
  if (immediate) flushKept();
  else if (keptTimer === undefined) keptTimer = setTimeout(flushKept, KEPT_WRITE_MS);
}

function reconcileStorageEntry(id: string, saved: KeptDraft | undefined, singleKeyRemoved = false) {
  const local = namedDrafts.get(id);
  if (!saved) {
    if (!local || isEmptyDraft(local)) {
      if (draftSyncStates.get(id)?.kind === 'conflict') transitionDraftSync(id, { type: 'cleared' });
    } else if (draftSyncStates.get(id)?.kind === 'conflict') {
      if (hasPersistableDraft(local)) transitionDraftSync(id, { type: 'storageRemoved' });
    } else if (singleKeyRemoved && hasPersistableDraft(local) && !keptDirty.has(id)) {
      markKept(id, null, false, false);
    }
    return;
  }
  const savedRev = storedRevision(saved);
  if (!local || isEmptyDraft(local)) {
    if (keptDirty.has(id)) return;
    const next = draftFromKept(saved);
    if (isEmptyDraft(next)) return;
    deliveryOf(next).revision = savedRev;
    cancelBroadcast(id);
    storeNamedDraft(id, next);
    transitionDraftSync(id, { type: 'persisted' });
    notifyDraft(id, next, 'edit', true);
    return;
  }
  if (revision(local) === savedRev || samePersistableContent(local, saved)) {
    deliveryOf(local).revision = savedRev;
    keptDirty.delete(id);
    transitionDraftSync(id, { type: 'persisted' });
    return;
  }
  // Storage caught up to an ancestor revision already in our pending causal chain.
  if (keptDirty.get(id)?.bases.has(savedRev)) return;
  // Never silently overwrite an active non-empty draft from a storage event.
  transitionDraftSync(id, { type: 'conflictDetected', remote: remoteFromKept(saved, 'storage') });
}

/** Reconciles cross-window localStorage updates without overwriting active non-empty drafts. */
function onStorageEvent(ev: StorageEvent) {
  if (ev.key === null) {
    resetKeptIndex();
    const ids = new Set<string>([...draftListeners.keys(), ...syncListeners.keys(), ...namedDrafts.keys(), ...draftSyncStates.keys()]);
    for (const id of ids) reconcileStorageEntry(id, undefined, false);
    return;
  }
  const id = draftIdFromStorageKey(ev.key);
  if (keptIndexLoaded) keptIndexStale = true;
  if (!id) return;
  if (!draftListeners.has(id) && !syncListeners.has(id) && !namedDrafts.has(id) && !draftSyncStates.has(id)) return;
  const area = browserStorage();
  if (!area) return;
  const read = readKeptEntry(area, id);
  if (read.kind === 'unavailable' || read.kind === 'corrupted') return;
  reconcileStorageEntry(id, read.kind === 'present' ? read.row : undefined, read.kind === 'missing');
}

/** Loads a single missing named draft from storage when this page has no local copy yet. */
function loadMissingKept(id: string) {
  if (namedDrafts.has(id) || keptDirty.has(id)) return;
  const area = browserStorage();
  if (!area) return;
  const read = readKeptEntry(area, id);
  if (read.kind !== 'present') return;
  const draft = draftFromKept(read.row);
  if (isEmptyDraft(draft)) return;
  deliveryOf(draft).revision = storedRevision(read.row);
  namedDrafts.set(id, draft);
}

function readLegacyKept(area: Storage, now: number): { rows: Array<[string, KeptDraft]>; rawCount: number } | null {
  let raw: string | null;
  try {
    raw = area.getItem(legacyKeptKey);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rows: Array<[string, KeptDraft]> = [];
  for (const entry of parsed.slice(-MAX_KEPT_DRAFTS)) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || !validKept(entry[1])) {
      continue;
    }
    const [id, row] = entry;
    if (now - row.at >= DRAFT_RETENTION_MS) continue;
    rows.push([id, row]);
  }
  return { rows, rawCount: parsed.length };
}

function writeLegacyKept(area: Storage, rows: ReadonlyArray<[string, KeptDraft]>) {
  try {
    if (rows.length === 0) {
      area.removeItem(legacyKeptKey);
      if (keptIndexLoaded) keptIndexStale = true;
    } else {
      area.setItem(legacyKeptKey, JSON.stringify(rows));
    }
  } catch {
    // Ignore best-effort shrink/cleanup failure.
  }
}

/** Rewrites the legacy single-array key keeping only valid, non-expired rows
 * accepted by `keep`, removing the key once empty. Returns the kept rows, or
 * null if the legacy key was absent or unreadable. */
function rewriteLegacy(area: Storage, keep: (id: string) => boolean, now = Date.now()): Array<[string, KeptDraft]> | null {
  const read = readLegacyKept(area, now);
  if (!read) return null;
  const kept = read.rows.filter(([id]) => keep(id));
  if (kept.length === 0 || kept.length !== read.rawCount) writeLegacyKept(area, kept);
  return kept;
}

/** One-time migration from the legacy single-array key (`<slug>.composerDrafts`)
 * into individual per-draft keys (`<slug>.composerDraft.<id>`). Retained strictly
 * to protect persisted user drafts across upgrade per AGENTS.md Rule 7, NOT as a
 * permanent fallback: superseded rows (whose standalone key already exists) are
 * dropped first, then remaining rows are migrated one by one and removed from
 * the legacy array so partial failures never re-import sent or superseded drafts. */
function migrateLegacyKept(area: Storage, now: number) {
  const pending = rewriteLegacy(
    area,
    (id) => {
      try {
        // Drop any legacy row already superseded by a standalone per-id key.
        return area.getItem(draftStorageKey(id)) === null;
      } catch {
        return true;
      }
    },
    now,
  );
  if (!pending || pending.length === 0) return;
  for (let i = 0; i < pending.length; i++) {
    const [id, row] = pending[i]!;
    const key = draftStorageKey(id);
    try {
      if (area.getItem(key) === null) area.setItem(key, JSON.stringify(row));
    } catch {
      // Leave only unmigrated, non-superseded rows in the legacy key for a later load.
      writeLegacyKept(area, pending.slice(i));
      return;
    }
    writeLegacyKept(area, pending.slice(i + 1));
  }
}

/** Loads the kept drafts once, under what this page holds already. */
function hydrateKept() {
  if (hydrated) return;
  hydrated = true;
  const area = browserStorage();
  if (area) {
    const now = Date.now();
    migrateLegacyKept(area, now);
    const keys = listKeptKeys(area);
    if (keys) {
      keptIndex.clear();
      keptIndexChars = 0;
      let hasExpired = false;
      for (const { id } of keys) {
        const read = readKeptEntry(area, id, now);
        if (read.kind === 'expired') {
          hasExpired = true;
          continue;
        }
        if (read.kind !== 'present') continue;
        setKeptIndexEntry(id, read.row.at, keptChars(read.row));
        if (namedDrafts.has(id) || keptDirty.has(id)) continue;
        const draft = draftFromKept(read.row);
        if (isEmptyDraft(draft)) continue;
        deliveryOf(draft).revision = storedRevision(read.row);
        namedDrafts.set(id, draft);
      }
      const len = safeStorageLength(area);
      keptIndexLoaded = len !== null;
      keptIndexStale = hasExpired || len === null;
      keptIndexAreaLen = len ?? -1;
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushKept);
    window.addEventListener('storage', onStorageEvent);
  }
  openDraftChannel();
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
  return normalizeDraft({ text, attachments, attachedFiles, mentions });
}

function openDraftChannel() {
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

function getDraftChannel() {
  hydrateKept();
  return openDraftChannel();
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
  if (isForgottenDraftId(id)) return;
  const existing = namedDrafts.get(id);
  const reply = msg.reply === true;
  const existingRev = revision(existing);
  const incomingRev = typeof msg.revision === 'string' && msg.revision ? msg.revision : undefined;
  const existingSync = draftSyncStates.get(id) ?? SAVED_SYNC_STATE;
  const existingStatus = existing ? deliveryOf(existing).snapshot()?.status : undefined;
  const inFlightOrUnsure = existingStatus === 'pending' || existingStatus === 'unsure';

  const parsed = msg.draft === null ? emptyDraft() : sanitizeDraft(msg.draft);
  if (!parsed) return;
  const incomingEmpty = msg.draft === null || isEmptyDraft(parsed);

  if (incomingEmpty) {
    if (!existing) return;
    // Ignore stale clears (e.g. another window acknowledging an older revision).
    if (reply || msg.base !== existingRev || existingSync.kind === 'conflict' || inFlightOrUnsure) return;
    const preserveImages = msg.omitAttachments === true || msg.draft === null;
    const next = emptyDraft();
    if (preserveImages) next.attachments = existing.attachments.map((a) => ({ ...a }));
    cancelBroadcast(id);
    storeNamedDraft(id, next);
    if (!preserveImages && isEmptyDraft(next)) namedReads.delete(id);
    const area = browserStorage();
    const read = area ? readKeptEntry(area, id) : undefined;
    if ((read?.kind === 'present' && storedRevision(read.row) === existingRev) || keptDirty.has(id)) {
      markKept(id, msg.base ?? existingRev, false, false);
    } else {
      transitionDraftSync(id, { type: 'cleared' });
    }
    notifyDraft(id, next, 'edit', preserveImages);
    return;
  }

  if (!existing) {
    if (keptDirty.has(id)) return;
    const next = copyDraft(parsed, true);
    if (incomingRev) deliveryOf(next).revision = incomingRev;
    cancelBroadcast(id);
    storeNamedDraft(id, next);
    if (storageHoldsRevision(id, incomingRev, next)) {
      transitionDraftSync(id, { type: 'persisted' });
    } else if (hasPersistableDraft(next)) {
      markKept(id, msg.base ?? null, false, false);
    }
    notifyDraft(id, next, reply ? 'reply' : 'edit', msg.omitAttachments === true);
    return;
  }

  // Identical draft content or revision: reconcile cleanly without conflict,
  // but never treat a broadcast alone as persisted unless storage already holds it.
  if ((incomingRev && incomingRev === existingRev) || samePersistableContent(existing, parsed)) {
    const replacedRev = existingRev;
    if (incomingRev) deliveryOf(existing).revision = incomingRev;
    if (storageHoldsRevision(id, incomingRev ?? existingRev ?? undefined, existing)) {
      transitionDraftSync(id, { type: 'persisted' });
    } else if (hasPersistableDraft(existing)) {
      markKept(id, msg.base ?? replacedRev, false, false);
    }
    return;
  }

  // Fast-forward only when the peer causally extends our clean, idle revision
  // (or an unpersisted remote adoption without local edits).
  const hasLocalDirty = keptDirty.get(id)?.local === true;
  const canFastForward =
    !reply && msg.base === existingRev && existingSync.kind !== 'conflict' && !hasLocalDirty && !broadcasts.has(id) && !inFlightOrUnsure;

  if (canFastForward) {
    const next = copyDraft(parsed, true);
    const preserveImages = msg.omitAttachments === true;
    if (preserveImages) next.attachments = existing.attachments.map((a) => ({ ...a }));
    if (incomingRev) deliveryOf(next).revision = incomingRev;
    cancelBroadcast(id);
    storeNamedDraft(id, next);
    if (storageHoldsRevision(id, incomingRev, next)) {
      transitionDraftSync(id, { type: 'persisted' });
    } else if (hasPersistableDraft(next)) {
      markKept(id, msg.base ?? existingRev, false, false);
    }
    notifyDraft(id, next, 'edit', preserveImages);
    return;
  }

  // Concurrent divergence: keep this window's draft intact and surface the conflict.
  transitionDraftSync(id, {
    type: 'conflictDetected',
    remote: {
      draft: copyDraft(parsed, msg.omitAttachments !== true),
      revision: incomingRev ?? newClientId(),
      source: 'window',
      at: Date.now(),
    },
  });
}

function cancelBroadcast(id: string) {
  const pending = broadcasts.get(id);
  if (pending) clearTimeout(pending.timer);
  broadcasts.delete(id);
  return pending;
}

function editNamedDraft(id: string, rawDraft: ComposerDraft, sync = true) {
  if (isForgottenDraftId(id)) return;
  const draft = normalizeDraft(rawDraft);
  const pending = cancelBroadcast(id);
  const empty = isEmptyDraft(draft);
  const previous = revision(namedDrafts.get(id));
  const base = pending && !empty ? pending.base : previous;
  storeNamedDraft(id, draft);
  if (empty) {
    transitionDraftSync(id, { type: 'cleared' });
    markKept(id, previous, true);
  } else {
    markKept(id, previous, false);
  }
  if (!sync) return;
  const publish = () => {
    broadcasts.delete(id);
    publishDraft(id, { base });
  };
  if (empty) publish();
  else broadcasts.set(id, { base, timer: setTimeout(publish, DRAFT_BROADCAST_MS) });
}

export function subscribeDraft(id: string, fn: DraftListener): () => void {
  syncActiveClientScope();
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

export function draftSyncStateOf(s: DraftSource): DraftSyncState {
  if (!s.id) return SAVED_SYNC_STATE;
  hydrateKept();
  return draftSyncStates.get(s.id) ?? SAVED_SYNC_STATE;
}

export function subscribeDraftSync(id: string, listener: () => void): () => void {
  getDraftChannel();
  let set = syncListeners.get(id);
  if (!set) {
    set = new Set();
    syncListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) syncListeners.delete(id);
  };
}

/** Retries persisting an unsaved draft to browser storage immediately.
 * Never overwrites an unresolved cross-window conflict. */
export function retryDraftSave(s: DraftSource): DraftSyncState {
  if (!s.id) return SAVED_SYNC_STATE;
  hydrateKept();
  const id = s.id;
  const current = draftSyncStates.get(id);
  if (current?.kind === 'conflict') return current;
  if (!keptDirty.has(id) && hasPersistableDraft(namedDrafts.get(id))) {
    keptDirty.set(id, { bases: new Set([revision(namedDrafts.get(id))]), at: nextDraftTimestamp(), local: true });
  }
  flushKept();
  return draftSyncStates.get(id) ?? SAVED_SYNC_STATE;
}

/** True when a stored entry is an already-observed baseline for conflict resolution
 * (neither a newer unseen third revision nor unrelated content). */
function matchesConflictStorage(
  saved: KeptDraft,
  remote: RemoteDraftSnapshot,
  local: ComposerDraft,
  localRev: Revision,
  previousBases: ReadonlySet<Revision> | undefined,
): boolean {
  const savedRev = storedRevision(saved);
  return (
    savedRev === remote.revision ||
    savedRev === localRev ||
    previousBases?.has(savedRev) === true ||
    samePersistableContent(remote.draft, saved) ||
    samePersistableContent(local, saved)
  );
}

/** Resolves a cross-window draft conflict explicitly by keeping this window's
 * draft or loading the competing window's draft. Never silently overwrites
 * another window's active editor or an unseen third stored revision. */
export function resolveDraftConflict(s: DraftSource, choice: 'mine' | 'theirs'): { draft: ComposerDraft; sync: DraftSyncState } {
  if (!s.id) return { draft: draftOf(s), sync: SAVED_SYNC_STATE };
  hydrateKept();
  const id = s.id;
  const curSync = draftSyncStates.get(id);
  const local = namedDrafts.get(id) ?? emptyDraft();
  if (curSync?.kind !== 'conflict') return { draft: cloneDraft(local), sync: curSync ?? SAVED_SYNC_STATE };

  // Verify storage did not advance to an unseen third revision before mutating local state or writing.
  const oldLocalRev = revision(local);
  const existingDirty = keptDirty.get(id);
  const previousBases = existingDirty?.bases;
  const area = browserStorage();
  const read = area ? readKeptEntry(area, id) : { kind: 'unavailable' as const };
  if (read.kind === 'present') {
    if (!matchesConflictStorage(read.row, curSync.remote, local, oldLocalRev, previousBases)) {
      const updated = transitionDraftSync(id, { type: 'conflictDetected', remote: remoteFromKept(read.row, 'storage') });
      return { draft: cloneDraft(local), sync: updated };
    }
    keptDirty.set(id, { bases: new Set([storedRevision(read.row)]), at: nextDraftTimestamp(), local: true });
  } else if (read.kind === 'missing' || read.kind === 'expired') {
    keptDirty.set(id, { bases: new Set([null]), at: nextDraftTimestamp(), local: true });
  } else if (!existingDirty) {
    keptDirty.set(id, { bases: new Set([curSync.remote.revision]), at: nextDraftTimestamp(), local: true });
  } else {
    existingDirty.at = nextDraftTimestamp();
    existingDirty.local = true;
  }

  if (choice === 'theirs') {
    const next = normalizeDraft(copyDraft(curSync.remote.draft, true));
    if (next.attachments.length === 0 && local.attachments.length > 0) {
      next.attachments = local.attachments.map((a) => ({ ...a }));
    }
    deliveryOf(next).revision = curSync.remote.revision;
    cancelBroadcast(id);
    storeNamedDraft(id, next);
    flushKept();
    const nextSync = draftSyncStates.get(id) ?? SAVED_SYNC_STATE;
    notifyDraft(id, next, 'edit', false);
    return { draft: cloneDraft(next), sync: nextSync };
  }

  const newRev = newClientId();
  deliveryOf(local).revision = newRev;
  storeNamedDraft(id, local);
  cancelBroadcast(id);
  flushKept();
  const nextSync = draftSyncStates.get(id) ?? SAVED_SYNC_STATE;
  if (nextSync.kind === 'saved') {
    // Broadcast with our causal parent `oldLocalRev` (not `remote.revision`) so peer windows
    // keep their active draft intact and see an updated conflict instead of being overwritten.
    publishDraft(id, { base: oldLocalRev });
  }
  return { draft: draftOf(s), sync: nextSync };
}

function retireDraft(id: string) {
  namedDrafts.delete(id);
  keptDirty.delete(id);
  cancelBroadcast(id);
  transitionDraftSync(id, { type: 'cleared' });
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

function readStateFor(source: ChatSource): DraftReadState {
  const id = source.id;
  if (!id) {
    let state = sourceReads.get(source);
    if (!state) {
      state = { token: Symbol(), retiredSeq: 0 };
      sourceReads.set(source, state);
    }
    return state;
  }
  let state = namedReads.get(id);
  if (!state) {
    state = { token: Symbol(), retiredSeq: 0 };
    namedReads.set(id, state);
    if (namedReads.size > MAX_DRAFTS * 2) namedReads.delete(namedReads.keys().next().value!);
  }
  return state;
}

function retireReads(source: ChatSource, upToSeq: number) {
  const cur = source.id ? namedReads.get(source.id) : sourceReads.get(source);
  if (cur && upToSeq > cur.retiredSeq) cur.retiredSeq = upToSeq;
}

export function captureImageRead(source: ChatSource) {
  const state = readStateFor(source);
  const { token } = state;
  const capturedSeq = ++readSeq;
  const id = source.id;
  return () => {
    const cur = id ? namedReads.get(id) : sourceReads.get(source);
    return cur?.token === token && capturedSeq > cur.retiredSeq;
  };
}

export function draftOf(s: DraftSource): ComposerDraft {
  if (s.id) {
    syncActiveClientScope();
    hydrateKept();
    loadMissingKept(s.id);
  }
  const d = s.id ? namedDrafts.get(s.id) : drafts.get(s);
  return d ? cloneDraft(d) : emptyDraft();
}

export function keepDraft(s: DraftSource, rawDraft: ComposerDraft, sync = true) {
  const draft = normalizeDraft(rawDraft);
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
  const sentDelivery = deliveryOf(sent);
  if (!delivery.follows(sentDelivery) || !current.text.startsWith(sent.text)) return;
  const latest = source.id ? namedDrafts.get(source.id) : drafts.get(source);
  if (latest && deliveryOf(latest) !== delivery) return;
  const retireUpTo = sentDelivery.submittedReadSeq() ?? readSeq;
  if (!latest && !isEmptyDraft(sent)) {
    retireReads(source, retireUpTo);
    return emptyDraft();
  }
  const next = normalizeDraft({
    text: current.text.slice(sent.text.length).replace(/^\n{1,2}/, ''),
    attachments: current.attachments.filter((a) => !sent.attachments.some((b) => a.id === b.id)),
    attachedFiles: current.attachedFiles.filter(
      (a) => !sent.attachedFiles.some((b) => a.path === b.path) || delivery.wasAppendedFile(a.path),
    ),
    mentions: current.mentions.filter((a) => !sent.mentions.some((b) => a.path === b.path)),
  });
  retireReads(source, retireUpTo);
  keepDraft(source, next);
  if (source.id) notifyDraft(source.id, next, 'edit', false);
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
  loadMissingKept(id);
  const cur = namedDrafts.get(id) ?? emptyDraft();
  const curDelivery = deliveryOf(cur);
  const extra = add.text?.trim() ? add.text : '';
  const text = appendDraftText(cur.text, extra);
  const files = [...cur.attachedFiles];
  const addedPaths: string[] = [];
  for (const f of add.files ?? []) {
    if (!f.path) continue;
    const already = files.some((x) => x.path === f.path);
    if (!already) {
      if (files.length >= MAX_FILE_ATTACHMENTS) continue;
      files.push(f.isDir ? { path: f.path, label: f.label, isDir: true } : { path: f.path, label: f.label });
    }
    if (addedPaths.length < MAX_FILE_ATTACHMENTS) addedPaths.push(f.path);
  }
  const readdedPendingFile = curDelivery.hasPending() && addedPaths.some((p) => !curDelivery.wasAppendedFile(p));
  if (text === cur.text && files.length === cur.attachedFiles.length && !readdedPendingFile) return;
  const next: ComposerDraft = { ...cur, text, attachedFiles: files };
  // Only an explicit hand-off can extend a pending send. Retyping the
  // same prefix is a new draft and must survive the earlier receipt.
  deliveries.set(next, curDelivery.extend(addedPaths));
  editNamedDraft(id, next);
  notifyDraft(id, next, 'edit', true);
}

// The drafts of a scope's chats and terminals (their sources' ids are in
// the client's scope) go with it.
onForgetClientScope((scope, origin) => {
  forgottenScopes.add(scope);
  const now = Date.now();
  const area = browserStorage();
  // Drop forgotten-scope rows directly from any legacy array before/independent of migration.
  if (area) rewriteLegacy(area, (id) => !inClientScope(id, scope), now);
  hydrateKept();
  for (const id of namedReads.keys()) if (inClientScope(id, scope)) namedReads.delete(id);
  const clearedIds = new Set<string>();
  for (const id of namedDrafts.keys()) {
    if (!inClientScope(id, scope)) continue;
    clearedIds.add(id);
    retireDraft(id);
  }
  for (const id of keptDirty.keys()) {
    if (!inClientScope(id, scope)) continue;
    clearedIds.add(id);
    keptDirty.delete(id);
  }
  for (const id of broadcasts.keys()) if (inClientScope(id, scope)) cancelBroadcast(id);
  for (const id of draftSyncStates.keys()) if (inClientScope(id, scope)) transitionDraftSync(id, { type: 'cleared' });
  for (const id of draftListeners.keys()) if (inClientScope(id, scope)) clearedIds.add(id);
  for (const id of clearedIds) notifyDraft(id, emptyDraft(), 'edit', false);
  if (origin === 'remote' && keptIndexLoaded) keptIndexStale = true;
  if (!area) return;
  const keys = listKeptKeys(area);
  if (!keys) return;
  for (const { id } of keys) {
    if (!inClientScope(id, scope)) continue;
    const read = readKeptEntry(area, id, now);
    if (read.kind === 'present') markKept(id, storedRevision(read.row), false);
    else if (read.kind === 'expired') markKept(id, null, false);
  }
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
  const prevSyncIds = [...draftSyncStates.keys()];
  draftSyncStates.clear();
  for (const id of prevSyncIds) notifyDraftSync(id);
  if (keptTimer !== undefined) clearTimeout(keptTimer);
  keptTimer = undefined;
  keptDirty.clear();
  resetKeptIndex();
  forgottenScopes.clear();
  lastDraftTimestamp = 0;
  const area = browserStorage();
  if (area) {
    try {
      area.removeItem(legacyKeptKey);
    } catch {
      // Ignore storage cleanup errors in tests.
    }
    const keys = listKeptKeys(area);
    if (keys) {
      for (const { key } of keys) {
        try {
          area.removeItem(key);
        } catch {
          // Ignore storage cleanup errors in tests.
        }
      }
    }
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('pagehide', flushKept);
    window.removeEventListener('storage', onStorageEvent);
  }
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
