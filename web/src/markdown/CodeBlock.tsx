// A fenced code block of rendered Markdown: a head with the info string and
// a copy button, and the code colored by its language. The frame is shared
// with blocks drawn otherwise (MermaidBlock.tsx), whose head carries more
// tools and whose body is not always the code.

import { memo, useEffect, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { Code } from '../highlight/Code';
import { languageByAlias } from '../highlight/languages';
import { t } from '../i18n';

/** How long the copy button shows that it copied. */
const COPIED_MS = 1500;

export interface CodeFrameProps {
  /** What the copy button copies: the block's source. */
  text: string;
  /** The fence's info string, shown in the head. */
  info: string;
  copyable: boolean;
  /** Buttons before the copy button. */
  tools?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function CodeFrame({ text, info, copyable, tools, className, children }: CodeFrameProps) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(id);
  }, [copied]);
  const copy = () => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => setCopied(true))
      .catch(() => {});
  };
  return (
    <div className={className ? `md-code ${className}` : 'md-code'}>
      {(info || copyable || tools) && (
        <div className="md-code-head">
          <span className="md-code-lang">{info}</span>
          <span className="md-code-tools">
            {tools}
            {copyable && (
              <button
                type="button"
                className="icon md-code-copy"
                title={copied ? t('markdown.copied') : t('markdown.copy')}
                aria-label={t('markdown.copy')}
                onClick={copy}
              >
                {copied ? <Check /> : <Copy />}
              </button>
            )}
          </span>
        </div>
      )}
      {children}
    </div>
  );
}

export const CodeBlock = memo(function CodeBlock({ text, info, copyable }: { text: string; info: string; copyable: boolean }) {
  return (
    <CodeFrame text={text} info={info} copyable={copyable}>
      <Code text={text} lang={languageByAlias(info)} />
    </CodeFrame>
  );
});
