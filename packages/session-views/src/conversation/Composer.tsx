// The composer of a chat (Claude-Code-inspired layout):
// - Rounded input box: an auto-growing Markdown textarea across its full
//   width with valid leading slash-command highlighting, and a toolbar
//   below it with the `+` menu (workspace files, images, Markdown preview
//   toggle) on the left and dictation / Stop / Steer / Send on the right (a
//   text-only composer keeps its field and few actions in one row); the
//   `/` command and `@` mention list above the box (files, terminals,
//   machines: mentions/; the kit's list in a popover, the field keeping the
//   keyboard); ArrowUp and ArrowDown recall
//   the user's earlier prompts (inputHistory.ts).
// - Bottom meta bar below the input box: project directory & Git branch on
//   the left; the model and effort dropdowns (without "More models"), the
//   permission mode dropdown, and the circular context-usage ring (its
//   hover card has the details and compaction) on the right.
//
// What every composer shares and what is a chat's: the field's interaction
// is the same for every source (its look, the growing field, Enter and
// Shift+Enter, IME composition, the Markdown keys, ArrowUp's history, the
// draft kept by the source's id, dictation, a refusal said with the text
// kept). What a chat's agent does with a message is the chat's alone, and
// only what the chat states (its ChatInfo, `chat`, and its capabilities)
// offers it: queueing or steering while a turn runs, Stop, sending held
// until the turn ends, the queued messages, images, `@` files, `/` commands,
// compact and the chat's options. A composer without a chat (the terminal
// preview's, terminalComposer.ts) has no turn: each message goes to its
// source at once, whatever its agent is doing.

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { MessageKey } from '@workspace/session-i18n';
import { conversationHost } from './host';
import { AttachmentStrip, FilePickerPopover } from './composer/AttachmentStrip';
import { CommandPopup } from './composer/CommandPopup';
import { editField } from './composer/editField';
import { ComposerBanners, type Failure } from './composer/ComposerBanners';
import { ComposerInputRow } from './composer/ComposerInputRow';
import { ComposerMetaBar } from './composer/ComposerMetaBar';
import { appendDraftText, baseNameOf, clearDrafts, grow, GROW_SLACK_PX, isMac } from '@workspace/conversation/drafts';
import { matchSlashCommands, menuAt, SIDE_COMMANDS, type MenuAt } from './composer/mentions';
import { QueuePanel } from './composer/QueuePanel';
import { useComposerAttachments } from './composer/useComposerAttachments';
import { useComposerDraft, type ChangeDraftText } from './composer/useComposerDraft';
import { useComposerMenu } from './composer/useComposerMenu';
import { useComposerSend } from './composer/useComposerSend';
import { useComposerDictation } from './composer/VoiceControl';
import { UsageLine, type FullBlocked, type UsageLineProps } from './ComposerControls';
import { useInputHistory } from './useInputHistory';
import { handleMarkdownKey } from './markdownEdit';
import {
  CATEGORY_MODE,
  CATEGORY_MODEL,
  CATEGORY_THOUGHT_LEVEL,
  configOf,
  NO_CAPABILITIES,
  type ChatError,
  type ChatInfo,
  type QueuedMessage,
  type Usage,
} from '@workspace/conversation/model';
import { errorText } from './parts';
import type { ChatSource, SideChat } from '@workspace/conversation/source';
import type { ComposerExtras } from './viewProps';
import './composer.css';

export { clearDrafts, grow, GROW_SLACK_PX, matchSlashCommands, menuAt, UsageLine };
export type { FullBlocked, MenuAt, UsageLineProps };

/** No messages queued (a composer without a chat has no queue). */
const NO_QUEUED: readonly QueuedMessage[] = [];

/** Imperative handle for a parent to prefill the composer draft (e.g. after Rewind). */
export interface ComposerHandle {
  /** Append a quote or rewound prompt without erasing work in progress. */
  append(value: string): void;
}

export interface ComposerProps extends ComposerExtras {
  source: ChatSource;
  agent: string;
  /** The chat as its host states it: with it alone the composer has a turn
   * and offers what the chat's capabilities allow (the file's header). */
  chat?: ChatInfo;
  usage?: Usage;
  /** A chat's: the messages queued for its agent. */
  queued?: readonly QueuedMessage[];
  /** A chat's: a turn runs (no turn without `chat`). */
  working?: boolean;
  /** A chat's: a permission or a question waits for the user. */
  waiting?: boolean;
  state?: string;
  stateError?: ChatError;
  viewOnly: boolean;
  /** The machine allows full access (its setting chat.allowFullAccess):
   * without it, and read-only, the values that give it are not offered. */
  allowFull?: boolean;
  /** A chat's: shows the card that waits for the user. */
  onShowWaiting?(): void;
  /** Whether the conversation has the user's message of that clientId (the
   * agent took it, or it is queued). */
  delivered?(clientId: string): boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  composerRef?: RefObject<ComposerHandle | null>;
  /** The user's prompts in the conversation as loaded, oldest first: what
   * ArrowUp recalls (inputHistory.ts), with what this page sent. */
  history?: readonly string[];
  /** The field the sent inputs ArrowUp recalls are held by
   * (inputHistory.ts); by default the source's chat (`chat:<id>`). */
  historyKey?: string;
  /** Told when the user sends a message (queued too) or a command, before
   * the source has it: the conversation follows to its end. */
  onSend?(): void;
  /** The conversation's side chats: `/btw <question>` opens one. Without
   * it the composer has no such command. */
  side?: SideChat;
  /** The source takes plain text only (the terminal preview's): no `+` menu
   * (files, images, the Markdown preview), no files or file explorer rows
   * dropped on the box. */
  textOnly?: boolean;
  /** The field's placeholder and accessible name instead of the chat's. */
  placeholder?: string;
  label?: string;
}

export const Composer = memo(function Composer({
  source,
  agent,
  base,
  branch,
  onProjectMenu,
  onBranchOpen,
  activity,
  modelPicker,
  compactOptions,
  pricingEnabled,
  chat,
  usage,
  queued: chatQueued = NO_QUEUED,
  working: turnRuns = false,
  waiting: turnWaits = false,
  state,
  stateError,
  viewOnly,
  allowFull = false,
  onShowWaiting,
  delivered,
  inputRef,
  composerRef,
  history,
  historyKey,
  onSend,
  side,
  textOnly = false,
  placeholder,
  label,
}: ComposerProps) {
  const caps = chat?.capabilities ?? NO_CAPABILITIES;
  // Only a chat has a turn and a queue: queueing, steering, Stop, sending
  // held for the turn's end and the queued messages are never a composer's
  // without one (the file's header).
  const working = chat !== undefined && turnRuns;
  const waiting = chat !== undefined && turnWaits;
  const queued = chat !== undefined ? chatQueued : NO_QUEUED;

  const [preview, setPreview] = useState(false);
  /** Why the last thing the user did was not done. */
  const [failed, setFailed] = useState<Failure | undefined>(undefined);
  /** The list the user closed (its kind and where its word begins). */
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  const live = useRef(true);
  const nextSelection = useRef<{ start: number; end: number } | undefined>(undefined);
  const hasUserCaretRef = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const inputs = useInputHistory(historyKey ?? (source.id ? `chat:${source.id}` : `composer:${listId}`));

  const [caret, setCaret] = useState(0);
  const { draft, draftRef, syncState, updateDraft, retrySave, resolveConflict, clear } = useComposerDraft({
    source,
    inputRef,
    backdropRef,
    nextSelection,
    hasUserCaretRef,
    live,
    preview,
    setPreview,
    setCaret,
  });

  const { text, attachments, attachedFiles } = draft;

  // Initialize caret to initial draft length once on mount without triggering a second commit.
  const initCaret = useRef(false);
  const effectiveCaret = initCaret.current ? caret : text.length;
  const setCaretTracked = useCallback((pos: number) => {
    initCaret.current = true;
    setCaret(pos);
  }, []);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (viewOnly && preview) setPreview(false);
  }, [viewOnly, preview]);

  const fail = useCallback((message: string) => {
    if (live.current) setFailed({ text: message });
  }, []);
  const run = useCallback(
    (p: () => Promise<void>, fallback: MessageKey = 'conversation.commandFailed') =>
      Promise.resolve()
        .then(p)
        .catch((e: unknown) => fail(errorText(e, agent, fallback))),
    [agent, fail],
  );

  const attach = useComposerAttachments({
    source,
    agent,
    base,
    viewOnly,
    textOnly,
    canImages: caps.images,
    draftRef,
    live,
    inputRef,
    plusBtnRef,
    updateDraft,
    setFailed,
    fail,
  });

  const composerTargetId = source.id || listId;
  const change = useCallback<ChangeDraftText>(
    (v, pos, patch, inputType) => {
      // execCommand synchronously echoes the edit through the field's input event.
      if (inputType !== undefined && draftRef.current.text === v) return;
      setFailed(undefined);
      if (pos !== undefined) setCaretTracked(pos);
      // A list closed stays closed until its word ends.
      if (!menuAt(v, pos ?? v.length)) setDismissed(undefined);
      updateDraft({ ...patch, text: v }, inputType);
      if (inputType === undefined) editField(inputRef.current, v);
    },
    [setCaretTracked, updateDraft, inputRef, draftRef],
  );

  // The side chat's command: the view's where the conversation has side
  // chats. An agent that forks no session keeps a command of that name of
  // its own; without one the rows say why there is none (side.notReady).
  const ownsSide = !!chat?.commands?.some((c) => (SIDE_COMMANDS as readonly string[]).includes(c.name.replace(/^\/+/, '').toLowerCase()));
  const sideReason: string | null | undefined = !side || (side.unsupported && ownsSide) ? undefined : (side.notReady ?? null);

  const { activate, prepareSend, ComposerSpeech, insertDictatedText, replaceDictatedRange, replaceDictatedDraft } = useComposerDictation({
    composerTargetId,
    agent,
    viewOnly,
    inputRef,
    draftRef,
    hasUserCaretRef,
    nextSelection,
    setPreview,
    change,
  });

  const submit = useComposerSend({
    source,
    agent,
    caps,
    activity,
    openSide: side?.open,
    sideReason,
    state,
    working,
    viewOnly,
    queued,
    prepareSend,
    delivered,
    history,
    recordHistory: inputs.record,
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
  });

  const menu = useComposerMenu({
    source,
    chat,
    canCompact: caps.compact,
    side: sideReason,
    viewOnly,
    preview,
    text,
    caret: effectiveCaret,
    dismissed,
    setDismissed,
    draftRef,
    live,
    inputRef,
    nextSelection,
    mergeFileChips: attach.mergeFileChips,
    change,
    base,
    fail,
  });

  useImperativeHandle(
    composerRef,
    () => ({
      append(value: string) {
        const next = appendDraftText(draftRef.current.text, value);
        setPreview(false);
        nextSelection.current = { start: next.length, end: next.length };
        change(next, next.length);
        queueMicrotask(() => inputRef.current?.focus());
      },
    }),
    [change, inputRef, draftRef],
  );

  const togglePreview = () => {
    setPreview((p) => {
      const next = !p;
      queueMicrotask(() => (next ? previewRef.current?.focus({ preventScroll: true }) : inputRef.current?.focus()));
      return next;
    });
  };

  const onBoxKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (viewOnly || textOnly) return;
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      togglePreview();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (menu.menuOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = menu.menuItems.length;
        menu.setActive((menu.shown + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
        e.preventDefault();
        menu.choose(menu.menuItems[menu.shown]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(menu.menuKey);
        return;
      }
    } else if (
      e.key === 'Tab' &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      menu.at &&
      menu.menuKey === dismissed &&
      menu.menuItems.length > 0
    ) {
      // Pressing Tab on a dismissed `/command` or `@file` token re-opens its menu
      // instead of silently guessing or leaving the input.
      e.preventDefault();
      setDismissed(undefined);
      return;
    }
    if (e.key === 'Escape' && working && !viewOnly) {
      e.preventDefault();
      e.stopPropagation();
      void submit.stopByKey();
      return;
    }

    const el = e.currentTarget;
    // ArrowUp / ArrowDown recall the user's earlier prompts where they would
    // not move the caret within the text (inputHistory.ts); an open list
    // took them above.
    if (!viewOnly) {
      const recalled = inputs.step(
        { key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey },
        { value: el.value, start: el.selectionStart, end: el.selectionEnd },
        history,
      );
      if (recalled) {
        e.preventDefault();
        nextSelection.current = { start: recalled.caret, end: recalled.caret };
        change(recalled.text, recalled.caret);
        return;
      }
    }

    // Markdown editing helpers (shortcuts, list/quote/fence continuation, Tab indent, paired wrap)
    const md = handleMarkdownKey(el.value, el.selectionStart, el.selectionEnd, {
      key: e.key,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
    });
    if (md) {
      e.preventDefault();
      nextSelection.current = { start: md.selectionStart, end: md.selectionEnd };
      change(md.text, md.selectionStart);
      return;
    }

    if (e.key !== 'Enter') return;
    // Cmd/Ctrl+Enter: force steer / interrupt-send while working, else send.
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (working && !submit.compact && submit.showSteerAction) submit.send(caps.steer ? 'steer' : 'interrupt');
      else submit.send();
      return;
    }
    // Shift+Enter without Markdown continuation: the field's own new line.
    if (e.shiftKey) return;
    e.preventDefault();
    if (e.altKey) {
      const pos = el.selectionStart;
      nextSelection.current = { start: pos + 1, end: pos + 1 };
      change(el.value.slice(0, pos) + '\n' + el.value.slice(el.selectionEnd), pos + 1);
      return;
    }
    submit.send();
  };

  const rawModel = configOf(chat, CATEGORY_MODEL);
  const model = useMemo(() => {
    if (!rawModel) return undefined;
    const allow = modelPicker?.visibleModels;
    if (!allow || allow.length === 0) return rawModel;
    const set = new Set(allow);
    return { ...rawModel, options: rawModel.options.filter((o) => set.has(o.value) || o.value === rawModel.currentValue) };
  }, [rawModel, modelPicker?.visibleModels]);
  const effort = configOf(chat, CATEGORY_THOUGHT_LEVEL);
  const mode = configOf(chat, CATEGORY_MODE);
  const setConfig = (id: string, value: string) =>
    run(async () => {
      await source.setConfig(id, value);
      if (id === rawModel?.id) modelPicker?.onModelChosen?.(value);
    });
  const fullBlocked: FullBlocked = viewOnly ? 'viewOnly' : allowFull ? undefined : 'off';
  const canCancelQueued = caps.cancelQueued && !viewOnly;
  const canSteerQueued = !!source.steerQueued && !viewOnly && (!!caps.steer || caps.cancelQueued);
  const handedOff = !!chat?.handedOff;
  const modLabel = isMac() ? '⌘' : 'Ctrl';
  const canBrowseFiles = !!(conversationHost.FilePicker && base?.m && base?.dir);
  const projectName = base?.dir ? baseNameOf(base.dir) || base.dir : undefined;

  return (
    <div className="conv-composer">
      <QueuePanel
        queued={queued}
        steeringId={submit.steeringId}
        canCancelQueued={canCancelQueued}
        canSteerQueued={canSteerQueued}
        canSteer={!!caps.steer}
        onClearAll={submit.clearAllQueued}
        onSteer={submit.steerQueuedItem}
        onEdit={submit.editQueued}
        onCancel={(q) => void submit.withdrawQueued(q)}
      />
      <div ref={boxRef} className="conv-box" {...attach.drop.props} onKeyDown={onBoxKeyDown}>
        {attach.drop.overlay}
        {menu.menuOpen && menu.at && (
          <CommandPopup
            anchor={boxRef}
            listId={listId}
            at={menu.at}
            items={menu.menuItems}
            shown={menu.shown}
            onHover={menu.setActive}
            onChoose={menu.choose}
            onClose={() => setDismissed(menu.menuKey)}
          />
        )}
        <ComposerBanners
          agent={agent}
          viewOnly={viewOnly}
          waiting={waiting}
          state={state}
          stateError={stateError}
          handedOff={handedOff}
          unsure={submit.unsure}
          draftSync={syncState}
          draft={draft}
          onRetryDraftSave={retrySave}
          onResolveDraftConflict={resolveConflict}
          failed={failed}
          onShowWaiting={onShowWaiting}
          onDismissFailed={() => setFailed(undefined)}
          sideDraft={submit.sideCommand && sideReason === null}
        />
        <AttachmentStrip
          attachedFiles={attachedFiles}
          attachments={attachments}
          viewOnly={viewOnly}
          onRemoveFile={attach.removeFileChip}
          onRemoveAttachment={attach.removeAttachment}
        />
        <ComposerInputRow
          agent={agent}
          base={base}
          text={text}
          preview={preview}
          pending={submit.pending}
          viewOnly={viewOnly}
          textOnly={textOnly}
          working={working}
          canQueue={caps.queue}
          canSteer={!!caps.steer}
          canImages={caps.images}
          canBrowseFiles={canBrowseFiles}
          sendDisabledReason={submit.sendDisabledReason}
          queues={submit.queues}
          showSteerAction={submit.showSteerAction}
          canSteerNow={submit.canSteerNow}
          modLabel={modLabel}
          label={label}
          placeholder={placeholder}
          validSlashToken={menu.validSlashToken}
          menuOpen={menu.menuOpen}
          listId={listId}
          shown={menu.shown}
          composerTargetId={composerTargetId}
          inputRef={inputRef}
          previewRef={previewRef}
          backdropRef={backdropRef}
          plusBtnRef={plusBtnRef}
          pickerRef={picker}
          hasUserCaretRef={hasUserCaretRef}
          ComposerSpeech={ComposerSpeech}
          getDraft={() => draftRef.current.text}
          insertDictatedText={insertDictatedText}
          replaceDictatedRange={replaceDictatedRange}
          replaceDictatedDraft={replaceDictatedDraft}
          onChange={(value, pos, inputType) => change(value, pos, undefined, inputType)}
          onSelect={setCaretTracked}
          onKeyDown={onKeyDown}
          onPaste={attach.onPaste}
          onBlur={() => setDismissed(menu.menuKey)}
          onFocus={() => {
            activate();
            setDismissed(undefined);
          }}
          onPickFiles={() => attach.setFilePickerOpen(true)}
          onAddFiles={attach.addFiles}
          onTogglePreview={togglePreview}
          onStop={submit.stop}
          onSend={submit.send}
        />
      </div>
      <ComposerMetaBar
        projectName={projectName}
        projectDir={base?.dir}
        branch={branch}
        onProjectMenu={onProjectMenu}
        onBranchOpen={onBranchOpen}
        model={model}
        effort={effort}
        mode={mode}
        usage={usage}
        viewOnly={viewOnly}
        fullBlocked={fullBlocked}
        canCompact={caps.compact}
        compactReady={submit.canCompactNow}
        compactDisabledReason={submit.compactDisabledReason}
        compacting={submit.compacting}
        compactOptions={compactOptions}
        pricingEnabled={pricingEnabled}
        onSetConfig={setConfig}
        onCompact={(instructions) => {
          void submit.runCompact(instructions);
        }}
      />
      {attach.filePickerOpen && base && (
        <FilePickerPopover
          anchor={plusBtnRef}
          base={base}
          attachedFiles={attachedFiles}
          onSelect={attach.replaceFileChips}
          onClose={(keyboard) => attach.closeFilePicker(keyboard)}
        />
      )}
    </div>
  );
});
