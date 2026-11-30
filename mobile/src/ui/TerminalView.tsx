import { useState, type FormEvent } from 'react';
import { CornerDownLeft, Send } from 'lucide-react';
import { t } from '../i18n/index.ts';
import type { MobileTerminalPane } from '../state/mobileStore.ts';

export interface TerminalViewProps {
  readonly terminals: readonly MobileTerminalPane[];
  readonly selectedTerminalId: string | null;
  readonly connected: boolean;
  readonly queueError: string | null;
  readonly onSelectTerminal: (id: string) => void;
  readonly onSendInput: (terminalId: string, data: string) => void;
}

export function TerminalView({ terminals, selectedTerminalId, connected, queueError, onSelectTerminal, onSendInput }: TerminalViewProps) {
  const [lineInput, setLineInput] = useState('');
  const active = terminals.find((term) => term.id === selectedTerminalId) ?? terminals[0] ?? null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!active || !lineInput) return;
    onSendInput(active.id, `${lineInput}\r`);
    setLineInput('');
  };

  return (
    <>
      <div className="main-scroll">
        <div className="section-header">
          <h2 className="section-title">{t('terminal.title')}</h2>
          {active?.subscribed && <span className="pill ok">{t('terminal.subscribed')}</span>}
        </div>

        {terminals.length > 1 && (
          <div className="filter-row">
            {terminals.map((term) => (
              <button
                key={term.id}
                type="button"
                className={`filter-chip ${term.id === active?.id ? 'active' : ''}`}
                onClick={() => onSelectTerminal(term.id)}
              >
                {term.title || term.id}
              </button>
            ))}
          </div>
        )}

        {!active ? (
          <div className="empty-state">{t('terminal.empty')}</div>
        ) : (
          <>
            <pre className="terminal-screen" aria-label={active.title}>
              {active.lines.join('')}
            </pre>
            <div className="key-strip">
              <button type="button" className="btn sm danger" disabled={!connected} onClick={() => onSendInput(active.id, '\x03')}>
                {t('terminal.ctrlC')}
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => onSendInput(active.id, '\r')}>
                <CornerDownLeft size={12} />
                {t('terminal.enter')}
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => onSendInput(active.id, '\t')}>
                Tab
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => onSendInput(active.id, '\x1b')}>
                Esc
              </button>
            </div>
          </>
        )}
        {queueError && <div className="error-text">{queueError}</div>}
      </div>

      <form className="composer-bar" onSubmit={handleSubmit}>
        <input
          type="text"
          className="input mono"
          value={lineInput}
          onChange={(e) => setLineInput(e.target.value)}
          placeholder={t('terminal.inputPlaceholder')}
          aria-label={t('terminal.inputPlaceholder')}
          disabled={!active}
        />
        <button type="submit" className="btn primary" disabled={!connected || !active || !lineInput}>
          <Send size={14} />
          {t('terminal.send')}
        </button>
      </form>
    </>
  );
}
