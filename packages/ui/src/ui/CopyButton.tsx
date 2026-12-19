import { useWindow } from '../window';
// A button that copies a text, showing a check for a moment once it did:
// an IconButton, or with withText a button with its name. It sits beside
// the text it copies (a row, a code block, a field), so it is always of the
// inline size (20/14), wherever that text is.
import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { t } from '../i18n/kit';
import { IconButton, IconButtonSize } from './IconButton';
import { Tooltip } from './Tooltip';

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
  /** The class of the button with its name (withText); an icon button takes
   * none: it is styled through a data-* attribute. */
  className?: string;
} & Data) {
  const window = useWindow();

  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const id = window.setTimeout(() => setDone(false), 1200);
    return () => window.clearTimeout(id);
  }, [done]);
  const name = label ?? t('ui.copy');
  const copy = () => {
    void navigator.clipboard
      ?.writeText(typeof text === 'function' ? text() : text)
      .then(() => setDone(true))
      .catch(() => {});
  };
  if (!withText)
    return (
      <IconButtonSize.Provider value="sm">
        <IconButton {...data} icon={done ? Check : Copy} label={name} data-copied={done || undefined} onPress={copy} />
      </IconButtonSize.Provider>
    );
  return (
    <Tooltip content={name}>
      <button
        type="button"
        className={['sm ui-copy-text', className].filter(Boolean).join(' ')}
        aria-label={name}
        data-copied={done || undefined}
        {...data}
        onClick={copy}
      >
        {done ? <Check aria-hidden /> : <Copy aria-hidden />}
        <span>{done ? t('ui.copied') : name}</span>
      </button>
    </Tooltip>
  );
}
