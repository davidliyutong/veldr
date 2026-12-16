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
  const { text, attachments, attachedFiles, mentions } = draft;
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
    const allowed = delivery === 'steer' || delivery === 'interrupt' ? canSteerNow : canSend;
    if (!allowed) return;
    if (attachments.length > MAX_ATTACHMENTS) return fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
    if (attachedFiles.length > MAX_FILE_ATTACHMENTS) return fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
    const sent = draftRef.current;
    const acknowledge = () => {
      if (!clear(sent)) showToast(t('conversation.send.changed'), 'warning');
    };
    if (sideCommand) {
      // Text only; the draft stays until the side chat has the question.
      setFailed(undefined);
      if (sideReason) return fail(sideReason);
      if (attachments.length > 0 || attachedFiles.length > 0) return fail(t('conversation.side.textOnly'));
      if (parsedSide.question !== '') recordHistory(body, history);
      setPending(true);
      openSide!(parsedSide.question).then(
        () => {
          if (!live.current) return;
          acknowledge();
          setPending(false);
        },
        (e: unknown) => {
          if (!live.current) return;
          setPending(false);
          setFailed({ text: errorText(e, agent, 'conversation.side.failed') });
        },
      );
      return;
    }
    onSend?.();
    setFailed(undefined);
    recordHistory(body, history);
    if (compact) {
      setPending(true);
      void runCompact(parsedCompact.instructions).then((ok) => {
        if (!live.current) return;
        if (ok) acknowledge();
        setPending(false);
      });
      return;
    }
    const content = promptContent(body, attachments, mentions, attachedFiles);
    if (!fits(content)) return fail(t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) }));
    if (deliveryOf(sent) !== receipt) return;
    const attempt = receipt.begin(source.m);
    if (!attempt) return;
    const { clientId } = attempt;
    setPending(true);
    if (!attempt.retry) {
      const accept = prepareSend();
      pendingNotice.current = accept ? { clientId, accept } : undefined;
    }
    const done = () => {
      if (receipt.accept(attempt)) {
        const same = live.current && draftRef.current.text === sent.text;
        acknowledge();
        if (same) accepted(clientId, sent.text);
      }
      if (live.current) setPending(false);
    };
    const effectiveDelivery = delivery ?? (working && caps.queue ? 'queue' : undefined);
    Promise.resolve()
      .then(() => (effectiveDelivery ? source.send(content, clientId, effectiveDelivery) : source.send(content, clientId)))
      .then(done, (e: unknown) => {
        if (deliveredRef.current?.(clientId)) return done();
        const unsure = unsureOf(e);
        receipt.reject(attempt, unsure);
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
      clear(sent);
      accepted(submission.clientId, sent.text);
    }
  }, [submission, receipt, delivered, clear, draftRef]);

  const stop = () => run(() => source.cancel());

  // ---- queue item actions (#4) ----
  const editQueued = (q: QueuedMessage) => {
    void run(async () => {
      const qText = blocksText(q.content);
      const qImages: Attachment[] = [];
      const qLinks: FileSuggestion[] = [];
      for (const b of q.content) {
        if (b.type === 'image' && typeof b.mimeType === 'string' && typeof b.data === 'string') {
          qImages.push(attachmentFromImage(b, qImages.length));
        } else if (b.type === 'resource_link') {
          const path = pathFromFileUri(b.uri);
          if (path && !qText.includes(`@${b.name}`)) qLinks.push({ path, label: b.name });
        }
      }
      const merge = (cur: ComposerDraft): ComposerDraft => ({
        ...cur,
        text: qText ? (cur.text.trim() ? `${qText}\n\n${cur.text}` : qText) : cur.text,
        attachments: [...qImages, ...cur.attachments],
        attachedFiles: [...new Map([...cur.attachedFiles, ...qLinks].map((f) => [f.path, f])).values()],
      });
      const combined = merge(draftRef.current);
      if (combined.attachments.length > MAX_ATTACHMENTS) return fail(t('conversation.attach.tooMany', { n: MAX_ATTACHMENTS }));
      if (combined.attachedFiles.length > MAX_FILE_ATTACHMENTS)
        return fail(t('conversation.attach.tooManyFiles', { n: MAX_FILE_ATTACHMENTS }));
      if (!fits(promptContent(combined.text, combined.attachments, combined.mentions, combined.attachedFiles)))
        return fail(t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) }));
      await source.cancelQueued(q.message);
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
      change(latest.text, caretPos, { attachments: latest.attachments, attachedFiles: latest.attachedFiles });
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
  const requeue = async (items: readonly QueuedMessage[]) => {
    for (const q of items) {
      const d: Delivery | undefined = turn.current.working && turn.current.queue ? 'queue' : undefined;
      await (d ? source.send(q.content, newClientId(), d) : source.send(q.content, newClientId()));
    }
  };

  const withdrawQueued = (q: QueuedMessage) =>
    run(async () => {
      await source.cancelQueued(q.message);
      undoToast(t('conversation.queued.withdrawn'), () => requeue([q]));
    });

  const clearAllQueued = () => {
    const items = [...queued];
    void Promise.allSettled(items.map((q) => source.cancelQueued(q.message))).then((results) => {
      const done = items.filter((_, i) => results[i]!.status === 'fulfilled');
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
