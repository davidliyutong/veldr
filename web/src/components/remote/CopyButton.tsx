// A button that copies a text, showing a check for a moment once it did,
// and a value shown with it (a path, a command, a key) in a monospace box.
import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { t } from '../../i18n';

export function CopyButton({ text, label, withText = false }: { text: string; label?: string; withText?: boolean }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const id = window.setTimeout(() => setDone(false), 1200);
    return () => window.clearTimeout(id);
  }, [done]);
  const name = label ?? t('remote.copy');
  return (
    <button
      type="button"
      className={withText ? 'sm remote-copy-text' : 'icon sm'}
      title={name}
      aria-label={name}
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => setDone(true))
          .catch(() => {});
      }}
    >
      {done ? <Check aria-hidden /> : <Copy aria-hidden />}
      {withText && <span>{done ? t('remote.copied') : name}</span>}
    </button>
  );
}

/** A value to copy: monospace, wrapped anywhere, with its copy button. */
export function CopyValue({ value, label, testId }: { value: string; label?: string; testId?: string }) {
  return (
    <div className="remote-value">
      <code className="remote-mono" data-testid={testId}>
        {value}
      </code>
      <CopyButton text={value} label={label} />
    </div>
  );
}
