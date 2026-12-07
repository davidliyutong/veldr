// A session page's "⋯": its actions in a sheet from the screen's foot, over
// the page, which stays as it is. A chat's: stop its turn. A terminal's:
// paste, copy its screen's text, its text size, fit it to the phone or give
// it back its size. A press beside the sheet, or back, closes it.
import { useState, type ReactNode } from 'react';
import { ClipboardCopy, ClipboardPaste, Maximize2, Minimize2, Square } from 'lucide-react';
import { paneHandle } from '../../../web/src/state/panes.ts';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { Segmented } from '../../../web/src/ui/Segmented.tsx';
import { setAppearance, useAppearance, type TerminalFontSize } from '../app/appearance.ts';
import { useApp } from '../app/context.ts';
import { navigateBack } from '../app/navigation.ts';
import { t } from '../i18n/index.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';
import { setFitted, useTerminalView } from '../terminal/view.ts';
import { errorText } from './errorText.ts';
import { Rows } from './Page.tsx';
import './sheet.css';

/** One action of a session's menu. */
export interface SessionAction {
  readonly id: string;
  readonly icon: ReactNode;
  readonly label: string;
  /** Said under it (what came of it, why it cannot run now). */
  readonly meta?: string;
  readonly disabled?: boolean;
  /** Runs it; the sheet closes once it resolves, unless it returns false. */
  readonly run: () => void | boolean | Promise<void | boolean>;
}

export function SessionSheet({
  title,
  actions,
  children,
}: {
  readonly title: string;
  readonly actions: readonly SessionAction[];
  readonly children?: ReactNode;
}) {
  return (
    <div className="m-sheet-backdrop" onClick={(e) => e.target === e.currentTarget && navigateBack()}>
      <div className="m-sheet" role="menu" aria-label={title}>
        <div className="m-sheet-title ellipsis">{title}</div>
        <Rows label={title}>
          {actions.map((a) => (
            <ListRow
              key={a.id}
              className={a.disabled ? 'm-row-plain' : undefined}
              icon={a.icon}
              title={a.label}
              meta={a.meta}
              onOpen={
                a.disabled
                  ? undefined
                  : () => {
                      void Promise.resolve(a.run()).then((stay) => {
                        if (stay !== false) navigateBack();
                      });
                    }
              }
              openProps={{ role: 'menuitem' }}
              data-action={a.id}
            />
          ))}
        </Rows>
        {children}
      </div>
    </div>
  );
}

/** A chat's actions. */
export function ChatSessionMenu({
  machineId,
  chatId,
  title,
}: {
  readonly machineId: string;
  readonly chatId: string;
  readonly title: string;
}) {
  const { hub } = useApp();
  const state = useMobileStore((s) => s.chatStates[machineId]?.[chatId]);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const running = state?.state === 'working' || state?.state === 'waiting' || state?.state === 'starting';
  return (
    <SessionSheet
      title={title}
      actions={[
        {
          id: 'stop',
          icon: <Square />,
          label: t('session.stop'),
          meta: running ? undefined : t('session.stopIdle'),
          disabled: !connected || !running,
          run: () => {
            try {
              void hub.opsRef.current!.cancelChat(machineId, chatId).promise.catch((err: unknown) => hub.setQueueError(errorText(err)));
            } catch (err) {
              hub.setQueueError(errorText(err));
            }
          },
        },
      ]}
    />
  );
}

/** A terminal's actions. */
export function TerminalSessionMenu({
  machineId,
  terminal,
  title,
}: {
  readonly machineId: string;
  readonly terminal: string;
  readonly title: string;
}) {
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const font = useAppearance((s) => s.appearance.terminalFont);
  const key = sessionKey(machineId, terminal);
  const fitted = useTerminalView((s) => !!s.fitted[key]);
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const [pasted, setPasted] = useState<'failed' | null>(null);
  const pane = () => paneHandle(machineId, terminal);
  return (
    <SessionSheet
      title={title}
      actions={[
        {
          id: 'paste',
          icon: <ClipboardPaste />,
          label: t('session.paste'),
          meta: pasted === 'failed' ? t('terminal.pasteFailed') : undefined,
          disabled: !connected,
          run: async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (text) pane()?.paste(text);
              return true;
            } catch {
              setPasted('failed');
              return false;
            }
          },
        },
        {
          id: 'copy',
          icon: <ClipboardCopy />,
          label: t('session.copyScreen'),
          meta: copied === 'done' ? t('session.copied') : copied === 'failed' ? t('session.copyFailed') : undefined,
          run: async () => {
            const text = pane()?.screenText() ?? '';
            try {
              await navigator.clipboard.writeText(text);
              setCopied('done');
              await new Promise((r) => setTimeout(r, 600));
              return true;
            } catch {
              setCopied('failed');
              return false;
            }
          },
        },
        fitted
          ? {
              id: 'restore',
              icon: <Minimize2 />,
              label: t('terminal.restoreSize'),
              meta: t('terminal.restoreSizeHint'),
              run: () => setFitted(key, false),
            }
          : {
              id: 'fit',
              icon: <Maximize2 />,
              label: t('terminal.fitPhone'),
              meta: t('terminal.fitPhoneHint'),
              disabled: !connected,
              run: () => setFitted(key, true),
            },
      ]}
    >
      <div className="m-setting">
        <span>{t('appearance.terminalFont')}</span>
        <Segmented<TerminalFontSize>
          aria-label={t('appearance.terminalFont')}
          value={font}
          onChange={(terminalFont) => setAppearance({ terminalFont })}
          options={(['sm', 'md', 'lg'] as const).map((v) => ({ value: v, label: t(`appearance.terminalFont.${v}`) }))}
        />
      </div>
    </SessionSheet>
  );
}
