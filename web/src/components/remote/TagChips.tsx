// Tags as chips (Settings › Remote Access › Users & Access): typing a tag
// and Enter, a comma or a space makes it a chip, Backspace in the empty
// field takes the last one back, each chip's × removes it. Tags have no
// spaces or commas (backend/kernel/access/tags.ts), so a pasted list
// becomes chips at once. The chips and the field stay on one line, which
// scrolls to the field as chips are added.
import { useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { t } from '../../i18n';
import { Tooltip } from '../../ui';

const SEPARATOR = /[\s,]+/;

/** The tags of text, without repeats. */
export function splitTags(text: string): string[] {
  return [...new Set(text.split(SEPARATOR).filter(Boolean))];
}

/** Chips and what is typed after them, which a form takes as one more chip. */
export function useChips(initial: readonly string[] = []) {
  const [tags, setTags] = useState<string[]>([...initial]);
  const [draft, setDraft] = useState('');
  return {
    tags,
    draft,
    setTags,
    setDraft,
    /** The chips and the draft as a tag. */
    all: (): string[] => [...new Set([...tags, ...splitTags(draft)])],
    /** Starts over with tags. */
    reset(next: readonly string[] = []) {
      setTags([...next]);
      setDraft('');
    },
  };
}

export type Chips = ReturnType<typeof useChips>;

export function TagChips({
  id,
  chips,
  label,
  placeholder,
  disabled,
}: {
  id?: string;
  chips: Chips;
  /** The field's accessible name. */
  label: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const { tags, draft } = chips;
  // The line scrolls to the field as it grows while typing.
  useLayoutEffect(() => {
    const el = box.current;
    if (el && focused) el.scrollLeft = el.scrollWidth;
  }, [tags.length, draft, focused]);
  const add = (more: readonly string[]) => {
    const next = [...new Set([...tags, ...more])];
    if (next.length !== tags.length) chips.setTags(next);
  };
  const remove = (tag: string) => {
    chips.setTags(tags.filter((x) => x !== tag));
    input.current?.focus();
  };
  return (
    <div
      ref={box}
      className={['access-chips', focused && 'focused', disabled && 'disabled'].filter(Boolean).join(' ')}
      data-chips=""
      onMouseDown={(e) => {
        // A press beside the chips puts the caret in the field.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          input.current?.focus();
        }
      }}
    >
      {tags.map((tag) => (
        <span key={tag} className="access-chip" data-chip={tag}>
          <span className="access-chip-text">{tag}</span>
          {!disabled && (
            <Tooltip content={t('access.chips.remove', { tag })}>
              <button
                type="button"
                className="access-chip-remove"
                aria-label={t('access.chips.remove', { tag })}
                onClick={() => remove(tag)}
              >
                <X aria-hidden />
              </button>
            </Tooltip>
          )}
        </span>
      ))}
      <input
        ref={input}
        id={id}
        value={draft}
        placeholder={tags.length ? undefined : placeholder}
        aria-label={label}
        disabled={disabled}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          if (draft.trim()) {
            add(splitTags(draft));
            chips.setDraft('');
          }
        }}
        onChange={(e) => {
          const text = e.target.value;
          if (!SEPARATOR.test(text)) return chips.setDraft(text);
          // Whatever a separator ends becomes chips; the rest is still being typed.
          const parts = text.split(SEPARATOR);
          const rest = parts.pop() ?? '';
          add(parts.filter(Boolean));
          chips.setDraft(rest);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && draft.trim()) {
            // A tag typed: a chip, not the form's submit.
            e.preventDefault();
            add(splitTags(draft));
            chips.setDraft('');
          } else if (e.key === 'Backspace' && draft === '' && tags.length) {
            e.preventDefault();
            chips.setTags(tags.slice(0, -1));
          }
        }}
      />
    </div>
  );
}
