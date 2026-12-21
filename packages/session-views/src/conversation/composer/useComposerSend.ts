// Composer send, compact, stop, and queued-message actions hook.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { t, type MessageKey } from '@workspace/session-i18n';
import {
  attachmentFromImage,
  fits,
  formatBytes,
  MAX_ATTACHMENTS,
  MAX_FILE_ATTACHMENTS,
  pathFromFileUri,
  promptContent,
  type Attachment,
} from '@workspace/conversation/attach';
import { blocksText, MAX_PROMPT, type Capabilities, type QueuedMessage } from '@workspace/conversation/model';
import { errorText } from '../parts';
import type { ChatSource, Delivery, FileSuggestion } from '@workspace/conversation/source';
import { sendFailure, unsureOf, type Failure } from './ComposerBanners';
import { deliveryOf, draftOf, keepDraft, newClientId, type ComposerDraft } from '@workspace/conversation/drafts';
import type { ChangeDraftText } from './useComposerDraft';
import { parseCompact, parseSide } from './mentions';
import type { DisabledReason } from '@workspace/ui/disabled';
import { showToast, undoToast } from '@workspace/ui/toast';

interface QueuedFileRoles {
  readonly attachedFiles: ReadonlyMap<string, FileSuggestion>;
  readonly mentions: ReadonlyMap<string, FileSuggestion>;
}

const MAX_REMEMBERED_QUEUED_ROLES = 256;
/** Remembers exact attachment vs mention roles for messages sent from this
 * window, keyed by clientId, so editing a queued item restores original roles
 * even with same-named files or literal typed `@name`. Bounded FIFO. */
const rememberedQueuedRoles = new Map<string, QueuedFileRoles>();

function storeQueuedRoles(clientId: string, roles: QueuedFileRoles): void {
  rememberedQueuedRoles.delete(clientId);
  if (roles.attachedFiles.size === 0 && roles.mentions.size === 0) return;
  rememberedQueuedRoles.set(clientId, roles);
  while (rememberedQueuedRoles.size > MAX_REMEMBERED_QUEUED_ROLES) {
    const oldest = rememberedQueuedRoles.keys().next().value;
    if (oldest === undefined) break;
    rememberedQueuedRoles.delete(oldest);
  }
}

function rememberQueuedRoles(clientId: string, attachedFiles: readonly FileSuggestion[], mentions: readonly FileSuggestion[]): void {
  storeQueuedRoles(clientId, {
    attachedFiles: new Map(attachedFiles.map((f) => [f.path, f])),
    mentions: new Map(mentions.map((f) => [f.path, f])),
  });
}

function takeQueuedRoles(clientId: string | undefined): QueuedFileRoles | undefined {
  if (!clientId) return undefined;
  const roles = rememberedQueuedRoles.get(clientId);
  rememberedQueuedRoles.delete(clientId);
  return roles;
}

/** Whether `@name` appears in `text` as a standalone mention token: at start or
 * after whitespace (`mentionAt`), followed by end-of-string or whitespace (`placeMention`). */
function hasMentionToken(text: string, name: string): boolean {
  if (!name || /\s/.test(name)) return false;
  const needle = `@${name}`;
  let from = 0;
  while (true) {
    const idx = text.indexOf(needle, from);
    if (idx < 0) return false;
    const beforeOk = idx === 0 || /\s/.test(text[idx - 1]!);
    const afterIdx = idx + needle.length;
    const afterOk = afterIdx === text.length || /\s/.test(text[afterIdx]!);
    if (beforeOk && afterOk) return true;
    from = idx + 1;
  }
}

export function useComposerSend({
  source,
  agent,
  caps,
  activity,
  openSide,
  sideReason,
  state,
  working,
  viewOnly,
  queued,
  prepareSend,
  delivered,
  history,
  recordHistory,
  onSend,
  draftRef,
  draft,
  live,
  inputRef,
  nextSelection,
  setPreview,
  change,
  clear,
  setFailed,
  fail,
  run,
}: {
  source: ChatSource;
  agent: string;
  caps: Capabilities;
  activity?: 'compacting';
  /** `/btw`: opens a side chat with the question, and why it cannot now
   * (null: it can; undefined: `/btw` is a message as any other). */
  openSide?: (question: string) => Promise<void>;
  sideReason?: string | null;
  state?: string;
  working: boolean;
  viewOnly: boolean;
  queued: readonly QueuedMessage[];
  prepareSend: () => ((text: string) => void) | undefined;
  delivered?: (clientId: string) => boolean;
  history?: readonly string[];
  recordHistory: (value: string, history?: readonly string[]) => void;
  onSend?: () => void;
  draftRef: RefObject<ComposerDraft>;
  draft: ComposerDraft;
  live: RefObject<boolean>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  setPreview: Dispatch<SetStateAction<boolean>>;
  change: ChangeDraftText;
  clear: (sent: ComposerDraft | 'alreadyAccepted') => boolean;
  setFailed: Dispatch<SetStateAction<Failure | undefined>>;
  fail: (message: string) => void;
  run: (p: () => Promise<void>, fallback?: MessageKey) => Promise<void>;
}) {
  const [sending, setPending] = useState(false);
  const [compactPending, setCompactPending] = useState(false);
  const [steeringId, setSteeringId] = useState<string | undefined>(undefined);
  const { text, attachments, attachedFiles } = draft;
  const receipt = deliveryOf(draft);
  const attempt = useSyncExternalStore(receipt.subscribe, receipt.snapshot);
  const submission = attempt?.machine === source.m ? attempt : undefined;
  const pending = sending || submission?.status === 'pending' || submission?.status === 'accepted';
  const deliveredRef = useRef(delivered);
  const pendingNotice = useRef<{ clientId: string; accept: (text: string) => void } | undefined>(undefined);
  const accepted = (clientId: string, text: string) => {
    const notice = pendingNotice.current;
    if (notice?.clientId !== clientId) return;
    pendingNotice.current = undefined;
    notice.accept(text);
  };
  useLayoutEffect(() => {
    deliveredRef.current = delivered;
  });

  // ---- compacting (#9) ----
  const compacting = activity === 'compacting' || compactPending;
  const starting = state === 'starting';
  const canCompactNow = caps.compact && !viewOnly && !working && !pending && !starting && !compacting && state !== 'closed';
  const compactDisabledReason = viewOnly
    ? t('conversation.compact.disabledViewOnly')
    : working
      ? t('conversation.compact.disabledWorking')
      : starting
        ? t('conversation.compact.disabledStarting')
        : state === 'closed'
          ? t('conversation.compact.disabledClosed')
          : undefined;

  const runCompact = async (instructions?: string): Promise<boolean> => {
    setFailed(undefined);
    setCompactPending(true);
    try {
      await (instructions ? source.compact(instructions) : source.compact());
      return true;
    } catch (e: unknown) {
      fail(errorText(e, agent, 'conversation.commandFailed'));
      return false;
    } finally {
      if (live.current) setCompactPending(false);
    }
  };

  // ---- sending (#4) ----
  const body = text.replace(/\s+$/, '');
  const hasBody = body.trim() !== '' || attachments.length > 0 || attachedFiles.length > 0;
  const parsedCompact = caps.compact && !attachments.length && !attachedFiles.length ? parseCompact(body) : undefined;
  const compact = parsedCompact !== undefined;
  // A side chat (`/btw`): opened beside the turn that runs, never queued.
  const parsedSide = openSide && sideReason !== undefined ? parseSide(body) : undefined;
  const sideCommand = parsedSide !== undefined;
  const queues = working && !compact && !sideCommand;
  const canSend = !viewOnly && !pending && !starting && hasBody && (sideCommand ? true : compact ? !working : !working || caps.queue);
  /** Why Send cannot act now, which its hint says (it stays focusable and
   * hoverable, aria-disabled); undefined while it can. */
  const sendDisabledReason: DisabledReason | undefined = canSend
    ? undefined
    : viewOnly
      ? 'viewOnly'
      : pending
        ? 'running'
        : starting
          ? { text: t('conversation.send.starting', { agent }) }
          : !hasBody
            ? { text: t('conversation.send.empty') }
            : compact
              ? { text: t('conversation.compact.disabledWorking') }
              : { text: t('conversation.send.working', { agent }) };
  const showSteerAction = working && !viewOnly && !compact && !sideCommand && (!!caps.steer || caps.queue);
  const canSteerNow = showSteerAction && !pending && !starting && hasBody;

  const send = (delivery?: Delivery) => {
    // Snapshot text, attachments, file chips, mentions, and delivery receipt atomically
    // from one draft version so late edits or uncommitted renders cannot mix revisions.
    const sent = draftRef.current;
    const sentBody = sent.text.replace(/\s+$/, '');
    const sentHasBody = sentBody.trim() !== '' || sent.attachments.length > 0 || sent.attachedFiles.length > 0;
    const sentCompact = caps.compact && !sent.attachments.length && !sent.attachedFiles.length ? parseCompact(sentBody) : undefined;
    const sentSide = openSide && sideReason !== undefined ? parseSide(sentBody) : undefined;
    const sentReceipt = deliveryOf(sent);
    const sentSub = sentReceipt.snapshot();
    const sentPending =
      sending || (!!sentSub && sentSub.machine === source.m && (sentSub.status === 'pending' || sentSub.status === 'accepted'));
    const sentCanSend =
      !viewOnly &&
      !sentPending &&
      !starting &&
      sentHasBody &&
      (sentSide !== undefined ? true : sentCompact !== undefined ? !working : !working || caps.queue);
    const sentCanSteer =
      working &&
      !viewOnly &&
      sentCompact === undefined &&
      sentSide === undefined &&
      (!!caps.steer || caps.queue) &&
      !sentPending &&
      !starting &&
      sentHasBody;
    const allowed = delivery === 'steer' || delivery === 'interrupt' ? sentCanSteer : sentCanSend;
    if (!allowed) return;
    if (sent.attachments.length > MAX_ATTACHMENTS) return fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
    if (sent.attachedFiles.length > MAX_FILE_ATTACHMENTS) return fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
    const acknowledge = () => {
      const cleared = clear(sent);
      if (!cleared) showToast(t('conversation.send.changed'), 'warning');
      return cleared;
    };
    if (sentSide !== undefined) {
      // Text only; the draft stays until the side chat has the question.
      setFailed(undefined);
      if (sideReason) return fail(sideReason);
      if (sent.attachments.length > 0 || sent.attachedFiles.length > 0) return fail(t('conversation.side.textOnly'));
      const attempt = sentReceipt.begin(source.m);
      if (!attempt) return;
      if (sentSide.question !== '') recordHistory(sentBody, history);
      setPending(true);
      openSide!(sentSide.question).then(
        () => {
          if (sentReceipt.accept(attempt)) acknowledge();
          if (live.current) setPending(false);
        },
        (e: unknown) => {
          sentReceipt.reject(attempt, false);
          if (!live.current) return;
          setPending(false);
          setFailed({ text: errorText(e, agent, 'conversation.side.failed') });
        },
      );
      return;
    }
    onSend?.();
    setFailed(undefined);
    recordHistory(sentBody, history);
    if (sentCompact !== undefined) {
      const attempt = sentReceipt.begin(source.m);
      if (!attempt) return;
      setPending(true);
      void runCompact(sentCompact.instructions).then((ok) => {
        if (ok) {
          if (sentReceipt.accept(attempt)) acknowledge();
        } else {
          sentReceipt.reject(attempt, false);
        }
        if (live.current) setPending(false);
      });
      return;
    }
    const content = promptContent(sentBody, sent.attachments, sent.mentions, sent.attachedFiles);
    if (!fits(content)) return fail(t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) }));
    const attempt = sentReceipt.begin(source.m);
    if (!attempt) return;
    const { clientId } = attempt;
    rememberQueuedRoles(clientId, sent.attachedFiles, sent.mentions);
    setPending(true);
    if (!attempt.retry) {
      const accept = prepareSend();
      pendingNotice.current = accept ? { clientId, accept } : undefined;
    }
    const done = () => {
      if (sentReceipt.accept(attempt)) {
        const same = live.current && deliveryOf(draftRef.current) === sentReceipt;
        if (acknowledge() && same) accepted(clientId, sent.text);
      }
      if (live.current) setPending(false);
    };
    const effectiveDelivery = delivery ?? (working && caps.queue ? 'queue' : undefined);
    Promise.resolve()
      .then(() => (effectiveDelivery ? source.send(content, clientId, effectiveDelivery) : source.send(content, clientId)))
      .then(done, (e: unknown) => {
        if (deliveredRef.current?.(clientId)) return done();
        const unsure = unsureOf(e);
        if (!unsure) rememberedQueuedRoles.delete(clientId);
        sentReceipt.reject(attempt, unsure);
        if (!live.current) return;
        setPending(false);
        if (!unsure) setFailed(sendFailure(e, agent));
      });
  };

  useEffect(() => {
    if (!submission || receipt !== deliveryOf(draftRef.current) || submission !== receipt.snapshot()) return;
    if (submission.status === 'accepted') {
      // The original sender already updated storage while this pane remounted.
      clear('alreadyAccepted');
    } else if (submission.status === 'unsure' && delivered?.(submission.clientId) && receipt.accept(submission)) {
      const sent = draftRef.current;
      if (clear(sent)) accepted(submission.clientId, sent.text);
    }
  }, [submission, receipt, delivered, clear, draftRef]);

  const stop = () => run(() => source.cancel());

  // ---- queue item actions (#4) ----
  const editQueued = (q: QueuedMessage) => {
    void run(async () => {
      const qText = blocksText(q.content);
      const remembered = q.clientId ? rememberedQueuedRoles.get(q.clientId) : undefined;
      const linkNameCounts = new Map<string, number>();
      for (const b of q.content) {
        if (b.type === 'resource_link') linkNameCounts.set(b.name, (linkNameCounts.get(b.name) ?? 0) + 1);
      }
      const qImages: Attachment[] = [];
      const qLinks: FileSuggestion[] = [];
      const qMentions: FileSuggestion[] = [];
      for (const b of q.content) {
        if (b.type === 'image' && typeof b.mimeType === 'string' && typeof b.data === 'string') {
          qImages.push(attachmentFromImage(b, qImages.length));
        } else if (b.type === 'resource_link') {
          const path = pathFromFileUri(b.uri);
          if (path) {
            const attached = remembered?.attachedFiles.get(path);
            const mentioned = remembered?.mentions.get(path);
            if (attached || mentioned) {
              if (attached) qLinks.push(attached);
              if (mentioned) qMentions.push(mentioned);
            } else if (linkNameCounts.get(b.name) === 1 && hasMentionToken(qText, b.name)) {
              qMentions.push({ path, label: b.name });
            } else {
              qLinks.push({ path, label: b.name });
            }
          }
        }
      }
      const merge = (cur: ComposerDraft): ComposerDraft => ({
        ...cur,
        text: qText ? (cur.text.trim() ? `${qText}\n\n${cur.text}` : qText) : cur.text,
        attachments: [...qImages, ...cur.attachments],
        attachedFiles: [...new Map([...cur.attachedFiles, ...qLinks].map((f) => [f.path, f])).values()],
        mentions: [...new Map([...cur.mentions, ...qMentions].map((f) => [f.path, f])).values()],
      });
      const combined = merge(draftRef.current);
      if (combined.attachments.length > MAX_ATTACHMENTS) return fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
      if (combined.attachedFiles.length > MAX_FILE_ATTACHMENTS)
        return fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
      if (!fits(promptContent(combined.text, combined.attachments, combined.mentions, combined.attachedFiles)))
        return fail(t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) }));
      await source.cancelQueued(q.message);
      if (q.clientId) rememberedQueuedRoles.delete(q.clientId);
      if (!live.current) {
        keepDraft(source, merge(draftOf(source)));
        return;
      }
      // Cancellation already succeeded. Preserve even an over-limit draft
      // if more attachments arrived while waiting, and guard the next send.
      const latest = merge(draftRef.current);
      const caretPos = qText ? qText.length : latest.text.length;
      nextSelection.current = { start: caretPos, end: caretPos };
      setPreview(false);
      change(latest.text, caretPos, {
        attachments: latest.attachments,
        attachedFiles: latest.attachedFiles,
        mentions: latest.mentions,
      });
      if (latest.attachments.length > MAX_ATTACHMENTS) fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
      else if (latest.attachedFiles.length > MAX_FILE_ATTACHMENTS) fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
      inputRef.current?.focus();
    });
  };

  const steerQueuedItem = (q: QueuedMessage) => {
    if (!source.steerQueued) return;
    const mode: 'steer' | 'interrupt' = caps.steer ? 'steer' : 'interrupt';
    setSteeringId(q.message);
    void run(() => source.steerQueued!(q.message, mode)).finally(() => {
      if (live.current) setSteeringId((cur) => (cur === q.message ? undefined : cur));
    });
  };

  // Withdrawn messages come back by Undo: sent again, in their order, as
  // new messages (queued while a turn runs, else the next prompt).
  const turn = useRef({ working, queue: caps.queue });
  turn.current = { working, queue: caps.queue };
  const requeue = async (items: readonly { q: QueuedMessage; roles?: QueuedFileRoles }[]) => {
    for (const { q, roles } of items) {
      const clientId = newClientId();
      if (roles) storeQueuedRoles(clientId, roles);
      const d: Delivery | undefined = turn.current.working && turn.current.queue ? 'queue' : undefined;
      try {
        await (d ? source.send(q.content, clientId, d) : source.send(q.content, clientId));
      } catch (e: unknown) {
        if (!unsureOf(e)) rememberedQueuedRoles.delete(clientId);
        throw e;
      }
    }
  };

  const withdrawQueued = (q: QueuedMessage) =>
    run(async () => {
      await source.cancelQueued(q.message);
      const roles = takeQueuedRoles(q.clientId);
      undoToast(t('conversation.queued.withdrawn'), () => requeue([{ q, roles }]));
    });

  const clearAllQueued = () => {
    const items = [...queued];
    void Promise.allSettled(items.map((q) => source.cancelQueued(q.message))).then((results) => {
      const done = items.filter((_, i) => results[i]!.status === 'fulfilled').map((q) => ({ q, roles: takeQueuedRoles(q.clientId) }));
      if (done.length) undoToast(t('conversation.queued.cleared', { n: done.length }), () => requeue(done));
      if (!live.current) return;
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstErr) fail(errorText(firstErr.reason, agent, 'conversation.commandFailed'));
    });
  };

  /** Esc's Stop: the turn ends where the user may not have looked, so it
   * says so. */
  const stopByKey = () =>
    run(async () => {
      await source.cancel();
      showToast(t('conversation.stoppedByKey', { agent }));
    });

  return {
    pending,
    unsure: submission?.status === 'unsure',
    steeringId,
    compacting,
    canCompactNow,
    compactDisabledReason,
    compact,
    sideCommand,
    queues,
    canSend,
    sendDisabledReason,
    showSteerAction,
    canSteerNow,
    runCompact,
    send,
    stop,
    editQueued,
    steerQueuedItem,
    withdrawQueued,
    clearAllQueued,
    stopByKey,
  };
}
