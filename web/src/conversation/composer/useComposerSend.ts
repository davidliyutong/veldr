// Composer send, compact, stop, and queued-message actions hook.
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { t, type MessageKey } from '../../i18n';
import type { Capabilities } from '../../plugins/chat/protocol';
import { attachmentFromImage, fits, formatBytes, MAX_ATTACHMENTS, pathFromFileUri, promptContent, type Attachment } from '../attach';
import { notifyComposerSent } from '../aiHooks';
import { blocksText, MAX_PROMPT, type QueuedMessage } from '../model';
import { errorText } from '../parts';
import type { ChatSource, Delivery, FileSuggestion } from '../source';
import { sendFailure, unsureOf, type Failure } from './ComposerBanners';
import { newClientId, type ComposerDraft } from './drafts';
import { parseCompact } from './mentions';

export function useComposerSend({
  source,
  agent,
  caps,
  activity,
  state,
  working,
  viewOnly,
  queued,
  composerTargetId,
  delivered,
  history,
  recordHistory,
  onSend,
  draftRef,
  text,
  attachments,
  attachedFiles,
  mentions,
  live,
  inputRef,
  nextSelection,
  updateDraft,
  setAttachments,
  addFileChips,
  setPreview,
  change,
  clear,
  setFailed,
  setUnsure,
  fail,
  run,
}: {
  source: ChatSource;
  agent: string;
  caps: Capabilities;
  activity?: 'compacting';
  state?: string;
  working: boolean;
  viewOnly: boolean;
  queued: readonly QueuedMessage[];
  composerTargetId: string;
  delivered?: (clientId: string) => boolean;
  history?: readonly string[];
  recordHistory: (value: string, history?: readonly string[]) => void;
  onSend?: () => void;
  draftRef: RefObject<ComposerDraft>;
  text: string;
  attachments: readonly Attachment[];
  attachedFiles: readonly FileSuggestion[];
  mentions: readonly FileSuggestion[];
  live: RefObject<boolean>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  nextSelection: RefObject<{ start: number; end: number } | undefined>;
  updateDraft: (patch: Partial<ComposerDraft>) => ComposerDraft;
  setAttachments: Dispatch<SetStateAction<Attachment[]>>;
  addFileChips: (list: FileSuggestion[]) => void;
  setPreview: Dispatch<SetStateAction<boolean>>;
  change: (v: string, pos?: number) => void;
  clear: () => void;
  setFailed: Dispatch<SetStateAction<Failure | undefined>>;
  setUnsure: Dispatch<SetStateAction<boolean>>;
  fail: (message: string) => void;
  run: (p: () => Promise<void>, fallback?: MessageKey) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [compactPending, setCompactPending] = useState(false);
  const [steeringId, setSteeringId] = useState<string | undefined>(undefined);
  /** The message last sent whose outcome is not known: its id, which
   * sending the same content again keeps (the host takes a message of one
   * id once), and its content. unsure: the connection ended before the
   * answer, and it shows in the conversation once the host has it. */
  const outstanding = useRef<{ clientId: string; key: string } | undefined>(undefined);
  const deliveredRef = useRef(delivered);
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
  const queues = working && !compact;
  const canSend = !viewOnly && !pending && !starting && hasBody && (compact ? !working : !working || caps.queue);
  const showSteerAction = working && !viewOnly && !compact && (!!caps.steer || caps.queue);
  const canSteerNow = showSteerAction && !pending && !starting && hasBody;

  const send = (delivery?: Delivery) => {
    const allowed = delivery === 'steer' || delivery === 'interrupt' ? canSteerNow : canSend;
    if (!allowed) return;
    onSend?.();
    setFailed(undefined);
    recordHistory(body, history);
    if (compact) {
      setPending(true);
      void runCompact(parsedCompact.instructions).then((ok) => {
        if (!live.current) return;
        if (ok) clear();
        setPending(false);
      });
      return;
    }
    const content = promptContent(body, attachments, mentions, attachedFiles);
    if (!fits(content)) return fail(t('conversation.attach.promptTooLarge', { max: formatBytes(MAX_PROMPT) }));
    notifyComposerSent(composerTargetId, draftRef.current.text);
    // The same message sent again (after its outcome was not known, or a
    // refusal) keeps its id: the host takes it once.
    const key = JSON.stringify(content);
    const before = outstanding.current;
    const clientId = before && before.key === key ? before.clientId : newClientId();
    outstanding.current = { clientId, key };
    setUnsure(false);
    setPending(true);
    const done = () => {
      if (outstanding.current?.clientId === clientId) outstanding.current = undefined;
      clear();
      if (live.current) setPending(false);
    };
    const effectiveDelivery = delivery ?? (working && caps.queue ? 'queue' : undefined);
    Promise.resolve()
      .then(() => (effectiveDelivery ? source.send(content, clientId, effectiveDelivery) : source.send(content, clientId)))
      .then(done, (e: unknown) => {
        if (deliveredRef.current?.(clientId)) return done();
        if (!live.current) return;
        setPending(false);
        // Sent, but whether the host took it is not known: the draft stays
        // until the conversation shows it, or the user sends it again.
        if (unsureOf(e) && outstanding.current?.clientId === clientId) setUnsure(true);
        else setFailed(sendFailure(e, agent));
      });
  };

  // A message whose outcome was not known is in the conversation: it was
  // taken, and the draft that was it goes.
  useEffect(() => {
    const o = outstanding.current;
    if (!o || pending || !delivered?.(o.clientId)) return;
    outstanding.current = undefined;
    setUnsure(false);
    if (JSON.stringify(promptContent(body, attachments, mentions, attachedFiles)) === o.key) clear();
    // body, attachments, mentions and attachedFiles are read when the message arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [delivered, pending]);

  const stop = () => run(() => source.cancel());

  // ---- queue item actions (#4) ----
  const editQueued = (q: QueuedMessage) => {
    void run(async () => {
      await source.cancelQueued(q.message);
      if (!live.current) return;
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
      if (qImages.length) {
        const nextImages = [...qImages, ...draftRef.current.attachments].slice(0, MAX_ATTACHMENTS);
        updateDraft({ attachments: nextImages });
        setAttachments(nextImages);
      }
      if (qLinks.length) addFileChips(qLinks);
      const curText = draftRef.current.text;
      const merged = qText ? (curText.trim() ? `${qText}\n\n${curText}` : qText) : curText;
      const caretPos = qText ? qText.length : curText.length;
      nextSelection.current = { start: caretPos, end: caretPos };
      setPreview(false);
      change(merged, caretPos);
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

  const clearAllQueued = () => {
    void Promise.allSettled(queued.map((q) => source.cancelQueued(q.message))).then((results) => {
      if (!live.current) return;
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (firstErr) fail(errorText(firstErr.reason, agent, 'conversation.commandFailed'));
    });
  };

  return {
    pending,
    steeringId,
    compacting,
    canCompactNow,
    compactDisabledReason,
    compact,
    queues,
    canSend,
    showSteerAction,
    canSteerNow,
    runCompact,
    send,
    stop,
    editQueued,
    steerQueuedItem,
    clearAllQueued,
  };
}
