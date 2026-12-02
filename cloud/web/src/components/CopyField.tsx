import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n/index.tsx';

async function copyText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      /* fall through */
    }
  }
  try {
    const el = document.createElement('textarea');
    el.value = value;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CopyField({ value, label }: { value: string; label?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (await copyText(value)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="copy-field">
      <span className="copy-field-value" aria-label={label}>
        {value}
      </span>
      <button type="button" className="btn btn-secondary btn-sm" onClick={handleCopy}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied ? t('common.copied') : t('common.copy')}</span>
      </button>
    </div>
  );
}
