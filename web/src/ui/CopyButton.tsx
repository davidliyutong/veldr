// A button that copies a text, showing a check for a moment once it did.
import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { t } from '../i18n';

type Data = Record<`data-${string}`, string | undefined>;

export function CopyButton({
  text,
  label,
  withText = false,
  className,
  ...data
}: {
  /** What it copies (read when pressed). */
  text: string | (() => string);
  /** Its tooltip and name ("Copy" by default). */
  label?: string;
  /** Shows its name beside the icon, and "Copied" once it did. */
  withText?: boolean;
  className?: string;
} & Data) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const id = window.setTimeout(() => setDone(false), 1200);
    return () => window.clearTimeout(id);
  }, [done]);
  const name = label ?? t('ui.copy');
  return (
    <button
      type="button"
      className={[withText ? 'sm ui-copy-text' : 'icon sm', className].filter(Boolean).join(' ')}
      title={name}
      aria-label={name}
      data-copied={done || undefined}
      {...data}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(typeof text === 'function' ? text() : text)
          .then(() => setDone(true))
          .catch(() => {});
      }}
    >
      {done ? <Check aria-hidden /> : <Copy aria-hidden />}
      {withText && <span>{done ? t('ui.copied') : name}</span>}
    </button>
  );
}
