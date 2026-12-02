import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CornerDownLeft, Maximize2, Send } from 'lucide-react';
import { t } from '../i18n/index.ts';
import { displayAgentName, type AgentStatus } from '../model/workspaces.ts';
import type { MobileTerminalPane } from '../state/mobileStore.ts';
import type { VtRenderLine } from '../terminal/vtScreen.ts';

export interface TerminalViewProps {
  readonly terminals: readonly MobileTerminalPane[];
  readonly selectedTerminalId: string | null;
  readonly activeTitle?: string;
  readonly workspaceTitle?: string;
  readonly agentKind?: string;
  readonly agentStatus?: AgentStatus;
  readonly subscribed?: boolean;
  readonly renderedLines?: readonly VtRenderLine[] | null;
  readonly cols?: number;
  readonly rows?: number;
  readonly connected: boolean;
  readonly queueError: string | null;
  readonly onBack?: () => void;
  readonly onSelectTerminal: (id: string) => void;
  readonly onSendInput: (terminalId: string, data: string) => void;
  readonly onFitPhone?: () => void;
}

export function TerminalView({
  terminals,
  selectedTerminalId,
  activeTitle,
  workspaceTitle,
  agentKind,
  agentStatus,
  subscribed,
  renderedLines,
  cols,
  rows,
  connected,
  queueError,
  onBack,
  onSelectTerminal,
  onSendInput,
  onFitPhone,
}: TerminalViewProps) {
  const [lineInput, setLineInput] = useState('');
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('sm');
  const screenRef = useRef<HTMLPreElement | null>(null);
  const stickBottomRef = useRef(true);

  const legacyActive = terminals.find((term) => term.id === selectedTerminalId) ?? terminals[0] ?? null;
  const activeId = selectedTerminalId ?? legacyActive?.id ?? null;
  const title = activeTitle || legacyActive?.title || activeId || t('terminal.title');
  const isLive = subscribed ?? legacyActive?.subscribed ?? false;

  useEffect(() => {
    const el = screenRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [renderedLines, legacyActive?.lines.length]);

  const handleScreenScroll = () => {
    const el = screenRef.current;
    if (!el) return;
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const sendKey = (data: string) => {
    if (!activeId) return;
    stickBottomRef.current = true;
    onSendInput(activeId, data);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!activeId) return;
    stickBottomRef.current = true;
    onSendInput(activeId, `${lineInput}\r`);
    setLineInput('');
  };

  const cycleFont = () => {
    setFontSize((cur) => (cur === 'sm' ? 'md' : cur === 'md' ? 'lg' : 'sm'));
  };

  return (
    <>
      <div className="main-scroll terminal-layout">
        {onBack && (
          <div className="subview-bar">
            <button type="button" className="btn sm" onClick={onBack}>
              <ArrowLeft size={14} />
              {workspaceTitle || t('workspaces.back')}
            </button>
            <div className="badge-row">
              {agentKind && <span className="pill">{displayAgentName(agentKind)}</span>}
              {agentStatus === 'blocked' && <span className="pill danger">{t('workspaces.agentStatus.blocked')}</span>}
              {agentStatus === 'working' && <span className="pill warn">{t('workspaces.agentStatus.working')}</span>}
              {agentStatus === 'done' && <span className="pill ok">{t('workspaces.agentStatus.done')}</span>}
              {isLive && <span className="pill ok">{t('terminal.subscribed')}</span>}
            </div>
          </div>
        )}

        <div className="section-header">
          <h2 className="section-title clamp-1">{title}</h2>
          <div className="badge-row">
            {cols && rows && (
              <span className="pill mono">
                {cols}×{rows}
              </span>
            )}
            <button type="button" className="btn sm" onClick={cycleFont} aria-label={t('terminal.fontSize')}>
              {fontSize === 'sm' ? 'A-' : fontSize === 'md' ? 'A' : 'A+'}
            </button>
            {onFitPhone && activeId && (
              <button type="button" className="btn sm" disabled={!connected} onClick={onFitPhone} title={t('terminal.fitPhone')}>
                <Maximize2 size={12} />
                {t('terminal.fitPhone')}
              </button>
            )}
          </div>
        </div>

        {!onBack && terminals.length > 1 && (
          <div className="filter-row">
            {terminals.map((term) => (
              <button
                key={term.id}
                type="button"
                className={`filter-chip ${term.id === activeId ? 'active' : ''}`}
                onClick={() => onSelectTerminal(term.id)}
              >
                {term.title || term.id}
              </button>
            ))}
          </div>
        )}

        {!activeId ? (
          <div className="empty-state">{t('terminal.empty')}</div>
        ) : (
          <>
            <pre ref={screenRef} onScroll={handleScreenScroll} className={`terminal-screen font-${fontSize}`} aria-label={title}>
              {renderedLines
                ? renderedLines.map((line, i) => (
                    <span key={line.key} className="vt-line">
                      {line.runs.length === 0
                        ? ' '
                        : line.runs.map((run, idx) =>
                            run.className ? (
                              <span key={idx} className={run.className}>
                                {run.text}
                              </span>
                            ) : (
                              run.text
                            ),
                          )}
                      {i < renderedLines.length - 1 ? '\n' : ''}
                    </span>
                  ))
                : (legacyActive?.lines.join('') ?? '')}
            </pre>

            <div className="key-strip">
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\x1b[A')} aria-label="Up">
                <ArrowUp size={13} />
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\x1b[B')} aria-label="Down">
                <ArrowDown size={13} />
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\x1b[D')} aria-label="Left">
                <ArrowLeft size={13} />
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\x1b[C')} aria-label="Right">
                <ArrowRight size={13} />
              </button>
              <button type="button" className="btn sm primary" disabled={!connected} onClick={() => sendKey('\r')}>
                <CornerDownLeft size={12} />
                {t('terminal.enter')}
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\x1b')}>
                Esc
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('\t')}>
                Tab
              </button>
              <button type="button" className="btn sm approve" disabled={!connected} onClick={() => sendKey('y\r')}>
                y↵
              </button>
              <button type="button" className="btn sm" disabled={!connected} onClick={() => sendKey('n\r')}>
                n↵
              </button>
              <button type="button" className="btn sm danger" disabled={!connected} onClick={() => sendKey('\x03')}>
                {t('terminal.ctrlC')}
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
          disabled={!activeId}
        />
        <button type="submit" className="btn primary" disabled={!connected || !activeId}>
          <Send size={14} />
          {t('terminal.send')}
        </button>
      </form>
    </>
  );
}
