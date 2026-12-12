// A list's filter field. In the wide layout "/" puts the keyboard in it
// from anywhere on the page that is not a field (the key it shows at its
// end), as a mouse user's lists do; a phone has no such key, and its field
// is a search field at a finger's size.
import { useEffect, useRef } from 'react';
import { Search } from 'lucide-react';
import { openOverlays } from '../../../../web/src/ui/overlay.ts';
import { useLayout } from '../lib/layout.tsx';

/** Whether a key goes to a field (or another control that types). */
const typing = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])');

export function FilterField({
  value,
  onChange,
  label,
  id,
}: {
  value: string;
  onChange(next: string): void;
  /** Its placeholder and accessible name ("Filter devices"). */
  label: string;
  id?: string;
}) {
  const layout = useLayout();
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (layout !== 'wide') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      // Not under a dialog or a menu: the key is theirs.
      if (openOverlays('dialog') + openOverlays('popover') > 0) return;
      e.preventDefault();
      e.stopPropagation();
      ref.current?.focus();
      ref.current?.select();
    };
    // Before a list's own keys (its rows jump to what is typed).
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [layout]);
  return (
    <label className="portal-filter">
      <Search aria-hidden />
      <input
        ref={ref}
        id={id}
        type="search"
        value={value}
        placeholder={label}
        aria-label={label}
        aria-keyshortcuts={layout === 'wide' ? '/' : undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            onChange('');
          }
        }}
      />
      {layout === 'wide' && !value && (
        <kbd className="portal-filter-key" aria-hidden>
          /
        </kbd>
      )}
    </label>
  );
}

/** Whether a row's text has every word of a filter, case aside. */
export function matchesFilter(text: string, filter: string): boolean {
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = text.toLowerCase();
  return words.every((w) => hay.includes(w));
}
