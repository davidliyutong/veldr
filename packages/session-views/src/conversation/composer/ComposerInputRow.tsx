// Composer input row: Markdown preview, slash-highlight backdrop, textarea, `+` menu, dictation, Stop/Steer/Send actions.
import type { ClipboardEvent, ComponentType, KeyboardEvent, RefObject } from 'react';
import { ArrowUp, FastForward, ListPlus, Square, Zap } from 'lucide-react';
import { t } from '@workspace/session-i18n';
import { disabledTriggerProps, type DisabledReason } from '@workspace/ui/disabled';
import { Spinner } from '@workspace/ui/Spinner';
import { Tooltip } from '@workspace/ui/Tooltip';
import { Markdown } from '../../markdown/Markdown';
import { selectScope } from '../../selectionScope';
import type { ComposerSpeechProps } from '../aiHooks';
import { IMAGE_TYPES } from '@workspace/conversation/attach';
import type { Delivery } from '@workspace/conversation/source';
import { PlusMenu } from './ModeControls';
import { optionId } from '@workspace/ui/OptionList';

export function ComposerInputRow({
  agent,
  base,
  text,
  preview,
  pending,
  viewOnly,
  textOnly,
  working,
  canQueue,
  canSteer,
  canImages,
  canBrowseFiles,
  sendDisabledReason,
  queues,
  showSteerAction,
  canSteerNow,
  modLabel,
  label,
  placeholder,
  validSlashToken,
  menuOpen,
  listId,
  shown,
  composerTargetId,
  inputRef,
  previewRef,
  backdropRef,
  plusBtnRef,
  pickerRef,
  hasUserCaretRef,
  ComposerSpeech,
  getDraft,
  insertDictatedText,
  replaceDictatedRange,
  replaceDictatedDraft,
  onChange,
  onSelect,
  onKeyDown,
  onPaste,
  onBlur,
  onFocus,
  onPickFiles,
  onAddFiles,
  onTogglePreview,
  onStop,
  onSend,
}: {
  agent: string;
  base?: { m: string; dir: string };
  text: string;
  preview: boolean;
  pending: boolean;
  viewOnly: boolean;
  textOnly: boolean;
  working: boolean;
  canQueue: boolean;
  canSteer: boolean;
  canImages: boolean;
  canBrowseFiles: boolean;
  /** Why Send cannot act now (empty, view only, sending, …): its hint. */
  sendDisabledReason?: DisabledReason;
  queues: boolean;
  showSteerAction: boolean;
  canSteerNow: boolean;
  modLabel: string;
  label?: string;
  placeholder?: string;
  validSlashToken?: string;
  menuOpen: boolean;
  listId: string;
  shown: number;
  composerTargetId: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  previewRef?: RefObject<HTMLDivElement | null>;
  backdropRef: RefObject<HTMLDivElement | null>;
  plusBtnRef: RefObject<HTMLButtonElement | null>;
  pickerRef: RefObject<HTMLInputElement | null>;
  hasUserCaretRef: RefObject<boolean>;
  ComposerSpeech?: ComponentType<ComposerSpeechProps>;
  getDraft: () => string;
  insertDictatedText: ComposerSpeechProps['insertText'];
  replaceDictatedRange: ComposerSpeechProps['replaceRange'];
  replaceDictatedDraft: ComposerSpeechProps['setDraft'];
  onChange: (value: string, pos: number, inputType: string) => void;
  onSelect: (pos: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  onBlur: () => void;
  onFocus: () => void;
  onPickFiles: () => void;
  onAddFiles: (files: File[]) => void;
  onTogglePreview: () => void;
  onStop: () => void;
  onSend: (delivery?: Delivery) => void;
}) {
  return (
    <div
      className="conv-input-row"
      data-layout={textOnly ? 'inline' : 'stacked'}
      onMouseDown={(e) => {
        // The toolbar's blank space between its buttons is the field's,
        // as it was when the field filled the row.
        if (e.target !== e.currentTarget || e.button !== 0 || preview || viewOnly) return;
        e.preventDefault();
        inputRef.current?.focus();
      }}
    >
      <div className="conv-field" data-valid-slash={validSlashToken || undefined}>
        {preview && (
          <div
            ref={previewRef}
            className="conv-composer-preview"
            role="region"
            tabIndex={-1}
            aria-label={t('conversation.markdown.previewLabel')}
            {...selectScope}
          >
            {text.trim() ? (
              <Markdown text={text} variant="compact" base={base} codeCopy={false} />
            ) : (
              <span className="conv-composer-preview-empty">{t('conversation.markdown.previewEmpty')}</span>
            )}
          </div>
        )}
        {!preview && validSlashToken && (
          <div ref={backdropRef} className="conv-input-backdrop" aria-hidden="true">
            <span className="conv-slash-highlight">{validSlashToken}</span>
            {text.slice(validSlashToken.length)}
          </div>
        )}
        <textarea
          ref={inputRef}
          hidden={preview}
          className={pending ? 'conv-input pending' : 'conv-input'}
          rows={1}
          value={text}
          disabled={viewOnly}
          readOnly={pending}
          aria-busy={pending || undefined}
          aria-label={label ?? t('conversation.composer.label', { agent })}
          aria-keyshortcuts="Enter"
          aria-autocomplete="list"
          aria-controls={menuOpen ? `${listId}-list` : undefined}
          aria-activedescendant={menuOpen ? optionId(listId, shown) : undefined}
          placeholder={
            viewOnly
              ? t('conversation.composer.viewOnly')
              : working && canQueue
                ? t('conversation.composer.queuePlaceholder', { agent })
                : (placeholder ?? t('conversation.composer.placeholder', { agent }))
          }
          spellCheck
          onChange={(e) => {
            hasUserCaretRef.current = true;
            onChange(e.target.value, e.target.selectionStart, (e.nativeEvent as InputEvent).inputType ?? '');
          }}
          onSelect={(e) => {
            hasUserCaretRef.current = true;
            onSelect(e.currentTarget.selectionStart);
          }}
          onScroll={(e) => {
            if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={onBlur}
          onFocus={() => {
            hasUserCaretRef.current = true;
            onFocus();
          }}
        />
      </div>
      {!textOnly && (
        <PlusMenu
          buttonRef={plusBtnRef}
          canBrowseFiles={canBrowseFiles}
          canImages={canImages}
          preview={preview}
          modLabel={modLabel}
          disabledReason={viewOnly ? 'viewOnly' : pending ? 'running' : undefined}
          onPickFiles={onPickFiles}
          onPickImages={() => pickerRef.current?.click()}
          onTogglePreview={onTogglePreview}
        />
      )}
      {canImages && !textOnly && (
        <input
          ref={pickerRef}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          multiple
          hidden
          tabIndex={-1}
          onChange={(e) => {
            onAddFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      )}
      <div className="conv-input-actions">
        {ComposerSpeech && (
          <ComposerSpeech
            targetId={composerTargetId}
            label={agent}
            disabled={viewOnly || pending}
            viewOnly={viewOnly}
            insertText={insertDictatedText}
            replaceRange={replaceDictatedRange}
            getDraft={getDraft}
            setDraft={replaceDictatedDraft}
            focusInput={() => inputRef.current?.focus()}
          />
        )}
        {working && !viewOnly && (
          <Tooltip content={t('conversation.stopHint', { agent })}>
            <button type="button" className="sm conv-stop" aria-label={t('conversation.stop')} aria-keyshortcuts="Escape" onClick={onStop}>
              <Square aria-hidden />
              <span className="conv-action-label">{t('conversation.stop')}</span>
            </button>
          </Tooltip>
        )}
        {showSteerAction && (
          <Tooltip content={t(canSteer ? 'conversation.steerHint' : 'conversation.interruptSendHint', { key: `${modLabel}+Enter` })}>
            <button
              type="button"
              className="ghost sm conv-steer"
              data-delivery={canSteer ? 'steer' : 'interrupt'}
              aria-label={t(canSteer ? 'conversation.steer' : 'conversation.interruptSend')}
              disabled={!canSteerNow}
              onClick={() => onSend(canSteer ? 'steer' : 'interrupt')}
            >
              {canSteer ? <Zap aria-hidden /> : <FastForward aria-hidden />}
              <span className="conv-action-label">{t(canSteer ? 'conversation.steer' : 'conversation.interruptSend')}</span>
            </button>
          </Tooltip>
        )}
        <Tooltip content={queues ? t('conversation.queueHint', { agent }) : t('conversation.sendHint')} disabledReason={sendDisabledReason}>
          <button
            type="button"
            className="primary conv-send"
            aria-label={queues ? t('conversation.queue') : t('conversation.send')}
            aria-busy={pending || undefined}
            onClick={() => onSend()}
            {...disabledTriggerProps(sendDisabledReason)}
          >
            {pending ? <Spinner /> : queues ? <ListPlus aria-hidden /> : <ArrowUp aria-hidden />}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
