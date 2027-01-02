// Pieces the conversation view's items share: what an item may call, what
// the cards that answer the agent may do, and the blocks of a message other
// than its text. A block's members are read as text only when they are
// strings (asText): the blocks come from a machine.

import { createContext, useLayoutEffect, useMemo, useState } from 'react';
import { FileText, ImageIcon, Square } from 'lucide-react';
import { HoldButton } from '@workspace/ui/HoldButton';
import { Spinner } from '@workspace/ui/Spinner';
import { hasMessage, t, type MessageKey } from '@workspace/session-i18n';
import type { MarkdownBase } from '../markdown/links';
import { asText, ownMeta, type ContentBlock, type ImageContent } from '@workspace/conversation/model';
import { chatMemory } from './chatMemory';
import type { BackgroundTask, PermissionReply, QuestionReply, RewindOptions } from '@workspace/conversation/source';

/** What the items of a conversation may call; the same object for every
 * item, so that an item that did not change is not drawn again. */
export interface ItemContext {
  /** The agent's name for people. */
  agent: string;
  /** The machine and working directory relative Markdown links and images
   * resolve against, when the conversation belongs to a machine. */
  base?: MarkdownBase;
  /** Opens a file the agent named (a location, a link to a resource). */
  openFile?: (path: string, line?: number) => void;
  /** Opens a referenced chat (e.g. the previous chat after switching agents). */
  openChat?: (chatId: string, kind?: string) => void;
  /** Trusts the chat's folder (ChatSource.trust); absent when the source
   * cannot or the view is read-only. */
  trust?: () => Promise<void>;
  /** Takes that back (ChatSource.untrust); absent as trust is. */
  untrust?: () => Promise<void>;
  /** When true (e.g. terminal preview curtain), images always render as clean
   * placeholder blocks instead of inline data URLs. */
  imagePlaceholderOnly?: boolean;
}

/** The answers this page gave to the cards of a chat, by the card's item
 * id: a permission's option id ('' when dismissed), ANSWERED or SKIPPED
 * for questions. Only an answer in it is shown as the user's own ("Your
 * choice"); any other one as answered, with no claim about where: the
 * page cannot tell another window's answer from its own before a reload,
 * or from one given while it was not attached. */
export type AnsweredCards = Map<string, string>;
export const ANSWERED = 'answered';
export const SKIPPED = 'skipped';

const MAX_ANSWERS = 500;
export const answeredOf = chatMemory(200, () => new Map<string, string>()).get;

/** Keeps the answer this page gave to a card (undefined: none after all). */
export function keepAnswer(a: AnsweredCards, item: string, answer: string | undefined) {
  a.delete(item);
  if (answer === undefined) return;
  a.set(item, answer);
  if (a.size > MAX_ANSWERS) a.delete(a.keys().next().value!);
}

/** What the cards of permissions and questions may do: a context of its
 * own, so that a change of it (the chat stops waiting, read-only) draws
 * the cards again and no other item. */
export interface Answering {
  /** Whether a blocking card that waits may be answered: not read-only, and
   * the chat's turn still runs (an answer to a blocking card of an ended turn
   * goes nowhere). */
  open: boolean;
  /** Whether a non-blocking async question may be answered: not read-only and
   * the chat is neither closed nor failed. */
  openAsync: boolean;
  /** The items of the cards that wait (model.ts waitingItems). */
  waiting: ReadonlySet<string>;
  viewOnly: boolean;
  /** The answers this page gave to the chat's cards (answeredOf). */
  answered: AnsweredCards;
  respond(permission: string, reply: PermissionReply): Promise<void>;
  answer(question: string, reply: QuestionReply): Promise<void>;
}

const nothing = () => Promise.resolve();
export const AnsweringContext = createContext<Answering>({
  open: false,
  openAsync: false,
  waiting: new Set(),
  viewOnly: true,
  answered: new Map(),
  respond: nothing,
  answer: nothing,
});

/** Dynamic timeline actions & live task state kept in a context apart from
 * ItemContext so memoized agent messages do not re-render when turn state or
 * background task lists change. */
export interface TimelineActions {
  /** Native lossless rewind of an idle chat to just before the user turn at `seq`. */
  rewind?: (seq: number, opts?: RewindOptions) => Promise<void>;
  /** True when the chat is idle and writable, but the agent lacks native rewind
   * (so UI surfaces an explicit "unsupported" notice instead of a lossy reset). */
  rewindUnsupported: boolean;
  /** Whether rewind supports restoring file checkpoints. */
  rewindFiles: boolean;
  /** Prefills the composer draft (used by truncate-only Rewind). */
  prefillComposer?: (text: string) => void;
  /** External rewind target requested from the pane header turn picker. */
  rewindTarget?: { seq: number; nonce: number };
  /** Clears the active external rewind target once cancelled or completed. */
  clearRewindTarget?: () => void;
  /** Fork the conversation up to `upToSeq`. */
  fork?: (upToSeq?: number) => void | Promise<void>;
  /** Whether a full-session fork (including forking from the last user turn) is native/lossless. */
  nativeFork: boolean;
  /** Whether a mid-conversation fork (from an earlier user turn) is native/lossless. */
  nativePartialFork: boolean;
  /** Sequence number of the latest user turn in the timeline (used to tell
   * full-session fork apart from partial mid-history fork). */
  lastUserSeq?: number;
  /** Terminate a running background task or subagent by BackgroundTask.id. */
  stopTask?: (taskId: string) => Promise<void>;
  /** Authoritative live background tasks indexed by toolCallId (from ChatInfo.tasks). */
  tasksByToolCall: ReadonlyMap<string, BackgroundTask>;
  /** Agent message item ids (`message:agent:item:<key>`) already covered by an
   * interactive QuestionItem card so inline follow-up questions are not duplicated. */
  questionSourceItems: ReadonlySet<string>;
}

const EMPTY_TASKS: ReadonlyMap<string, BackgroundTask> = new Map();
const EMPTY_STRINGS: ReadonlySet<string> = new Set();

export const TimelineActionsContext = createContext<TimelineActions>({
  rewindUnsupported: false,
  rewindFiles: false,
  nativeFork: false,
  nativePartialFork: false,
  tasksByToolCall: EMPTY_TASKS,
  questionSourceItems: EMPTY_STRINGS,
});

/** Why a command was not taken, in words: by the code of the source's
 * error (chatproto's codes, the hub's), else in general. */
export function errorText(e: unknown, agent: string, fallback: MessageKey): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  const key = `conversation.error.${typeof code === 'string' ? code : ''}`;
  return hasMessage(key) ? t(key, { agent }) : t(fallback, { agent });
}

// An image block is drawn when it is a raster image in base64 (decoded into
// a ref-counted LRU Blob ObjectURL, falling back to a data URL when
// URL.createObjectURL is unavailable) and not too large.
const RASTER = /^image\/(?:png|jpeg|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_IMAGE = 8 << 20;

/** Maximum cached Blob ObjectURLs kept in the LRU pool across unmounted images. */
export const MAX_BLOB_URLS = 32;

const validBase64Cache = new WeakMap<ImageContent, boolean>();

function isValidRasterImage(b: ImageContent): boolean {
  const cached = validBase64Cache.get(b);
  if (cached !== undefined) return cached;
  const type = asText(b.mimeType);
  const data = asText(b.data);
  const ok = Boolean(type && RASTER.test(type) && data !== undefined && data.length < MAX_IMAGE && BASE64.test(data));
  validBase64Cache.set(b, ok);
  return ok;
}

interface BlobPoolEntry {
  readonly url: string;
  refCount: number;
}

const blobUrlPool = new Map<string, BlobPoolEntry>();
let blobEvictTimer: ReturnType<typeof setTimeout> | undefined;

function evictUnreferencedBlobUrls(): void {
  let unreferenced = 0;
  for (const entry of blobUrlPool.values()) {
    if (entry.refCount === 0) unreferenced++;
  }
  if (unreferenced <= MAX_BLOB_URLS) return;
  for (const [k, entry] of blobUrlPool) {
    if (unreferenced <= MAX_BLOB_URLS) break;
    if (entry.refCount > 0) continue;
    blobUrlPool.delete(k);
    unreferenced--;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.url);
    }
  }
}

function scheduleBlobEviction(): void {
  if (blobEvictTimer !== undefined) return;
  blobEvictTimer = setTimeout(() => {
    blobEvictTimer = undefined;
    evictUnreferencedBlobUrls();
  }, 0);
}

function getOrCreateBlobUrl(key: string, mimeType: string, data: string): string {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob === 'undefined') {
    return `data:${mimeType};base64,${data}`;
  }
  const existing = blobUrlPool.get(key);
  if (existing) {
    blobUrlPool.delete(key);
    blobUrlPool.set(key, existing);
    return existing.url;
  }
  try {
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
    blobUrlPool.set(key, { url, refCount: 0 });
    scheduleBlobEviction();
    return url;
  } catch {
    return `data:${mimeType};base64,${data}`;
  }
}

function retainBlobUrl(key: string, mimeType: string, data: string): string {
  const url = getOrCreateBlobUrl(key, mimeType, data);
  const entry = blobUrlPool.get(key);
  if (entry) entry.refCount++;
  return url;
}

function releaseBlobUrl(key: string): void {
  const entry = blobUrlPool.get(key);
  if (!entry) return;
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount === 0) {
    blobUrlPool.delete(key);
    blobUrlPool.set(key, entry);
    scheduleBlobEviction();
  }
}

/** Revokes and clears all unreferenced Blob URLs (used for test isolation). */
export function clearBlobUrlPool(): void {
  if (blobEvictTimer !== undefined) {
    clearTimeout(blobEvictTimer);
    blobEvictTimer = undefined;
  }
  for (const [k, entry] of blobUrlPool) {
    if (entry.refCount > 0) continue;
    blobUrlPool.delete(k);
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.url);
    }
  }
}

function Base64Image({ mimeType, data, alt }: { mimeType: string; data: string; alt: string }) {
  const key = `${mimeType}\0${data}`;
  const syncUrl = useMemo(() => getOrCreateBlobUrl(key, mimeType, data), [key, mimeType, data]);
  const [effectUrl, setEffectUrl] = useState<{ key: string; url: string } | undefined>(undefined);

  useLayoutEffect(() => {
    const url = retainBlobUrl(key, mimeType, data);
    if (url !== syncUrl) setEffectUrl({ key, url });
    return () => releaseBlobUrl(key);
  }, [key, mimeType, data, syncUrl]);

  const src = effectUrl && effectUrl.key === key ? effectUrl.url : syncUrl;
  return <img className="conv-image" src={src} alt={alt} decoding="async" loading="lazy" />;
}

/** The path of a file:// URI, or undefined. */
function filePath(uri: string | undefined): string | undefined {
  if (uri === undefined) return undefined;
  try {
    const u = new URL(uri);
    return u.protocol === 'file:' && u.pathname ? decodeURIComponent(u.pathname) : undefined;
  } catch {
    return undefined;
  }
}

function Chip({ icon, label, title, onClick }: { icon: 'image' | 'file'; label: string; title?: string; onClick?: () => void }) {
  const Icon = icon === 'image' ? ImageIcon : FileText;
  const body = (
    <>
      <Icon aria-hidden />
      <span>{label}</span>
    </>
  );
  return onClick ? (
    <button type="button" className="conv-chip" data-tip={title} onClick={onClick}>
      {body}
    </button>
  ) : (
    <span className="conv-chip" data-tip={title}>
      {body}
    </span>
  );
}

function ImagePlaceholder({ label }: { label: string }) {
  return (
    <div className="conv-image-placeholder" data-image-placeholder="true" role="img" aria-label={label}>
      <ImageIcon aria-hidden />
      <span>{label}</span>
    </div>
  );
}

/** The blocks of a message that are not text: images, links to resources,
 * embedded resources, and the mark of an image the machine left out
 * (a text block marked image). Text is the caller's. */
export function Blocks({ blocks, ctx }: { blocks: readonly ContentBlock[]; ctx: ItemContext }) {
  const out = blocks.flatMap((b, i) => {
    switch (b.type) {
      case 'image': {
        if (ctx.imagePlaceholderOnly) return [<ImagePlaceholder key={i} label={t('conversation.imagePlaceholder')} />];
        if (isValidRasterImage(b)) {
          return [<Base64Image key={i} mimeType={asText(b.mimeType)!} data={asText(b.data)!} alt={t('conversation.image')} />];
        }
        return [<Chip key={i} icon="image" label={t('conversation.image')} />];
      }
      case 'text':
        return ownMeta(b)?.image === true
          ? [
              ctx.imagePlaceholderOnly ? (
                <ImagePlaceholder key={i} label={t('conversation.imagePlaceholder')} />
              ) : (
                <Chip key={i} icon="image" label={t('conversation.image')} />
              ),
            ]
          : [];
      case 'resource_link': {
        const uri = asText(b.uri);
        const label = asText(b.title) || asText(b.name) || uri;
        if (!label) return [];
        const path = filePath(uri);
        const open = path && ctx.openFile;
        return [<Chip key={i} icon="file" label={label} title={uri} onClick={open ? () => open(path) : undefined} />];
      }
      case 'resource': {
        const res: unknown = b.resource;
        const uri = typeof res === 'object' && res !== null ? asText((res as { uri?: unknown }).uri) : undefined;
        return uri ? [<Chip key={i} icon="file" label={uri} title={uri} />] : [];
      }
      default:
        return [];
    }
  });
  return out.length ? <div className="ui-flow conv-chips">{out}</div> : null;
}

/** Whether a block's text was cut short on its machine. */
export const isShortened = (b: ContentBlock) => ownMeta(b)?.truncated === true;

/** The note under text that was cut short. */
export function Shortened() {
  return <div className="conv-note">{t('conversation.truncated')}</div>;
}

/** A duration in milliseconds formatted concisely: "450ms", "3.2s", "1m 12s". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const s = ms / 1000;
    return `${s < 10 ? s.toFixed(1).replace(/\.0$/, '') : Math.round(s)}s`;
  }
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

/** Inline button to terminate a running background task or subagent (#10):
 * held, since it ends a program the agent runs (docs/features/52-ui-components.md,
 * the guards); a press let go early says to hold. */
export function TaskStopButton({
  taskId,
  name,
  agent,
  stopTask,
  onError,
}: {
  taskId: string;
  name?: string;
  agent: string;
  stopTask: (taskId: string) => Promise<void>;
  onError?: (msg: string | undefined) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const label = name ? t('conversation.task.stopNamed', { name }) : t('conversation.task.stop');
  const stop = () => {
    if (stopping) return;
    setStopping(true);
    setFailed(undefined);
    onError?.(undefined);
    stopTask(taskId).then(
      () => setStopping(false),
      (err: unknown) => {
        setStopping(false);
        const msg = errorText(err, agent, 'conversation.commandFailed');
        setFailed(msg);
        onError?.(msg);
      },
    );
  };
  return (
    // The row it sits in opens on a click: the button's own stay its own.
    <span className="conv-task-stop-wrap" onClick={(e) => e.stopPropagation()}>
      <HoldButton
        className="conv-task-stop"
        danger
        label={label}
        hint={
          failed ??
          (stopping ? t('conversation.task.stopping') : t('conversation.task.stopHold', { name: name || t('conversation.task.stopThis') }))
        }
        disabled={stopping}
        onConfirm={stop}
      >
        {stopping ? <Spinner /> : <Square aria-hidden />}
        <span>{stopping ? t('conversation.task.stopping') : t('conversation.task.stop')}</span>
      </HoldButton>
    </span>
  );
}
