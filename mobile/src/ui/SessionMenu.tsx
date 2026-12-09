// A session page's "⋯": its actions in a sheet from the screen's foot, over
// the page, which stays as it is. A chat's: stop its turn. A terminal's:
// paste, copy its screen's text, its text size, fit it to the phone or give
// it back its size, end it (asked first). A row of the home list held (or
// its "⋯"): open it, select it with others, a permission's every option,
// stop a chat's turn, mark a finished one seen, end a terminal (asked
// first), copy its title and folder. A press beside the sheet, or back,
// closes it.
import { useState, type ReactNode } from 'react';
import {
  Archive,
  Check,
  CircleCheck,
  CircleX,
  ClipboardCopy,
  ClipboardPaste,
  Eye,
  Folder,
  Maximize2,
  Minimize2,
  Power,
  Square,
  ExternalLink,
  X,
} from 'lucide-react';
import { Dialog } from '../../../web/src/ui/Dialog.tsx';
import { useClosable } from '../../../web/src/dialogClose.ts';
import { paneHandle } from '../../../web/src/state/panes.ts';
import { ListRow } from '../../../web/src/ui/ListRow.tsx';
import { Segmented } from '../../../web/src/ui/Segmented.tsx';
import { setAppearance, useAppearance, type TerminalFontSize } from '../app/appearance.ts';
import { useApp } from '../app/context.ts';
import { navigateBack } from '../app/navigation.ts';
import { startSelecting } from '../app/selectMode.ts';
import { t } from '../i18n/index.ts';
import type { RowTarget } from '../app/nav.ts';
import type { MobileWorkspace } from '../model/workspaces.ts';
import { sessionKey, useMobileStore, type AttentionInboxItem } from '../state/mobileStore.ts';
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
  // A dialog to Close, and one the status bar dims under.
  useClosable(navigateBack);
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

/** Asks before a terminal's program ends (it cannot be undone), the
 * keyboard on Cancel; ends it once confirmed and says what came of it. */
function EndTerminalDialog({
  machineId,
  terminal,
  title,
  atWork,
  onClose,
}: {
  readonly machineId: string;
  readonly terminal: string;
  readonly title: string;
  /** An agent in it is at work: its current work is lost too. */
  readonly atWork: boolean;
  /** The dialog closes: after the end was asked for (ended), or cancelled. */
  readonly onClose: (ended: boolean) => void;
}) {
  const { hub } = useApp();
  const end = async () => {
    onClose(true);
    try {
      const reply = await hub.opsRef.current!.killTerminal(machineId, terminal).promise;
      if (!reply.ok) hub.setQueueError(errorText(reply.error ?? 'failed'));
      else useMobileStore.getState().showUndo({ text: t('row.ended', { title }) });
    } catch (err) {
      hub.setQueueError(errorText(err));
    }
  };
  return (
    <Dialog title={t('row.endTerminalTitle', { title })} onCancel={() => onClose(false)} data-dialog="end-terminal">
      <div className="dialog-body">{[t('row.endTerminalBody'), atWork ? t('row.endTerminalAgent') : ''].filter(Boolean).join(' ')}</div>
      <div className="dialog-actions">
        <button type="button" autoFocus onClick={() => onClose(false)}>
          {t('dialog.cancel')}
        </button>
        <button type="button" className="primary danger" onClick={() => void end()}>
          {t('row.endTerminal')}
        </button>
      </div>
    </Dialog>
  );
}

/** The sheet's action that ends a terminal: it asks first (onAsk), the
 * sheet staying until the dialog answers. */
const endAction = (connected: boolean, onAsk: () => void): SessionAction => ({
  id: 'end',
  icon: <CircleX />,
  label: t('row.endTerminal'),
  meta: t('row.endTerminalHint'),
  disabled: !connected,
  run: () => {
    onAsk();
    return false;
  },
});

/** Whether a terminal's agent is at work, as its record tells. */
const agentAtWork = (status: unknown): boolean => status === 'working' || status === 'blocked';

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
  const atWork = useMobileStore((s) => agentAtWork(s.terminalRecords[machineId]?.[terminal]?.agent_status));
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const [pasted, setPasted] = useState<'failed' | null>(null);
  const [ending, setEnding] = useState(false);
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
        endAction(connected, () => setEnding(true)),
      ]}
    >
      {ending && (
        <EndTerminalDialog
          machineId={machineId}
          terminal={terminal}
          title={title}
          atWork={atWork}
          onClose={(ended) => {
            setEnding(false);
            if (ended) navigateBack();
          }}
        />
      )}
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

/** Leaves the sheet, then runs then (once the history went back, which
 * the browser does after the call returns). */
function afterLeaving(then: () => void): void {
  const depth = useMobileStore.getState().nav.length;
  navigateBack();
  if (useMobileStore.getState().nav.length < depth) {
    then();
    return;
  }
  const stop = useMobileStore.subscribe((s) => {
    if (s.nav.length >= depth) return;
    stop();
    then();
  });
}

/** Copies text, saying in the action's line what came of it; the sheet
 * closes a moment after a copy, stays after a refusal. */
function useCopyAction() {
  const [copied, setCopied] = useState<{ readonly id: string; readonly ok: boolean } | null>(null);
  const meta = (id: string): string | undefined =>
    copied?.id === id ? (copied.ok ? t('session.copied') : t('session.copyFailed')) : undefined;
  const copy = async (id: string, text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ id, ok: true });
      await new Promise((r) => setTimeout(r, 600));
      return true;
    } catch {
      setCopied({ id, ok: false });
      return false;
    }
  };
  return { meta, copy };
}

/** What a permission's option is called: the agent's name for it, else
 * its kind's. */
const optionLabel = (o: { readonly kind: string; readonly name?: string }): string =>
  o.name ||
  (['allow_once', 'allow_session', 'allow_always', 'reject_once', 'reject_always'].includes(o.kind)
    ? t(`permission.${o.kind}` as 'permission.allow_once')
    : o.kind);

/** The actions of a row of the home list (held, or its "⋯"). */
export function RowSessionMenu({
  target,
  workspaces,
  attention,
}: {
  readonly target: RowTarget;
  readonly workspaces: readonly MobileWorkspace[];
  readonly attention: readonly AttentionInboxItem[];
}) {
  const { hub, session } = useApp();
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const { machineId, chatId, terminal } = target;
  const chat = useMobileStore((s) => (chatId ? s.chatStates[machineId]?.[chatId] : undefined));
  const hint = useMobileStore((s) => (chatId ? s.pendingApprovals[sessionKey(machineId, chatId)] : undefined));
  const { meta, copy } = useCopyAction();
  const item = target.attention ? attention.find((i) => i.id === target.attention) : undefined;
  const agent = workspaces
    .flatMap((w) => w.agents)
    .find((a) => a.machineId === machineId && (chatId ? a.chatId === chatId : a.terminal === terminal));
  const term =
    !agent && terminal
      ? workspaces.flatMap((w) => w.terminals).find((x) => x.machineId === machineId && x.terminal === terminal)
      : undefined;
  const title = item?.title || agent?.title || chat?.title || term?.title || t('chat.title');
  const folder = agent?.cwd || term?.cwd || '';
  const running = chat?.state === 'working' || chat?.state === 'waiting' || chat?.state === 'starting';
  const [confirmStop, setConfirmStop] = useState(false);
  const [ending, setEnding] = useState(false);
  const ops = () => hub.opsRef.current!;
  /** Ends the chat's agent; a refusal is told in the list. */
  const stopAgent = async (): Promise<void> => {
    if (!chatId) return;
    try {
      const reply = await ops().closeChat(machineId, chatId).promise;
      if (!reply.ok) hub.setQueueError(errorText(reply.error ?? 'failed'));
    } catch (err) {
      hub.setQueueError(errorText(err));
    }
  };
  const archive = async (): Promise<void> => {
    if (!chatId) return;
    try {
      const reply = await ops().archiveChat(machineId, chatId).promise;
      if (!reply.ok) {
        hub.setQueueError(errorText(reply.error ?? 'failed'));
        return;
      }
      useMobileStore.getState().showUndo({
        text: t('row.archived', { title }),
        undo: () =>
          void ops()
            .archiveChat(machineId, chatId, false)
            .promise.catch((err: unknown) => hub.setQueueError(errorText(err))),
      });
    } catch (err) {
      hub.setQueueError(errorText(err));
    }
  };
  const actions: SessionAction[] = [
    {
      id: 'open',
      icon: <ExternalLink />,
      label: t('row.open'),
      // The sheet leaves first: the page opens over the home list.
      run: () => {
        afterLeaving(() => (chatId ? hub.openChatSession(machineId, chatId) : terminal && hub.openTerminalSession(machineId, terminal)));
        return false;
      },
    },
  ];
  // A row of a list whose rows are selected together: it starts the
  // selection, checked, and the sheet leaves.
  const rowKey = agent?.key ?? term?.key;
  const list = target.list;
  if (list && rowKey && !target.attention) {
    actions.push({
      id: 'select',
      icon: <CircleCheck />,
      label: t('select.start'),
      // The sheet leaves first so selection gets its own history entry over the list.
      run: () => {
        afterLeaving(() => startSelecting(list, rowKey));
        return false;
      },
    });
  }
  // A permission: each of its options, as the chat's card offers them.
  if (item?.kind === 'approval' && item.approvalId) {
    const options = hint?.approvalId === item.approvalId ? (hint.options ?? []) : [];
    const answers =
      options.length > 0
        ? options.map((o) => ({
            id: `option:${o.optionId}`,
            label: optionLabel(o),
            allow: o.kind.startsWith('allow'),
            optionId: o.optionId,
          }))
        : [
            { id: 'approve', label: t('chat.approve'), allow: true, optionId: undefined },
            { id: 'deny', label: t('chat.deny'), allow: false, optionId: undefined },
          ];
    for (const a of answers) {
      actions.push({
        id: a.id,
        icon: a.allow ? <Check /> : <X />,
        label: a.label,
        disabled: !connected,
        run: () => session.handleQuickApproval(item, a.allow ? 'approve' : 'deny', a.optionId),
      });
    }
  }
  if (chatId) {
    actions.push({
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
    });
    // Ending the agent: the chat stays (closed), the next message resumes it;
    // while it works, asked first, the keyboard on Cancel.
    if (chat && chat.state !== 'closed') {
      actions.push({
        id: 'close',
        icon: <Power />,
        label: t('row.stopAgent'),
        meta: t('row.stopAgentHint'),
        disabled: !connected,
        run: () => {
          if (running) {
            setConfirmStop(true);
            return false;
          }
          return stopAgent();
        },
      });
    }
    // Archiving a chat no pane shows: put back with Undo.
    if (chat && agent && !agent.inPane) {
      actions.push({
        id: 'archive',
        icon: <Archive />,
        label: t('row.archive'),
        disabled: !connected,
        run: () => archive(),
      });
    }
    if (agent?.status === 'done' && agent.seq !== undefined) {
      const seq = agent.seq;
      actions.push({ id: 'seen', icon: <Eye />, label: t('row.markSeen'), run: () => session.handleChatSeen(machineId, chatId, seq) });
    }
  }
  // A terminal (an agent CLI's): its program ended, asked first.
  if (terminal && !chatId) actions.push(endAction(connected, () => setEnding(true)));
  actions.push({
    id: 'copyTitle',
    icon: <ClipboardCopy />,
    label: t('row.copyTitle'),
    meta: meta('copyTitle'),
    run: () => copy('copyTitle', title),
  });
  if (folder) {
    actions.push({
      id: 'copyFolder',
      icon: <Folder />,
      label: t('row.copyFolder'),
      meta: meta('copyFolder') ?? folder,
      run: () => copy('copyFolder', folder),
    });
  }
  return (
    <SessionSheet title={title} actions={actions}>
      {ending && terminal && (
        <EndTerminalDialog
          machineId={machineId}
          terminal={terminal}
          title={title}
          atWork={agent ? agent.status === 'working' || agent.status === 'blocked' : false}
          onClose={(ended) => {
            setEnding(false);
            if (ended) navigateBack();
          }}
        />
      )}
      {confirmStop && (
        <Dialog title={t('row.stopAgentTitle', { title })} onCancel={() => setConfirmStop(false)} data-dialog="stop-agent">
          <div className="dialog-body">{t('row.stopAgentBody')}</div>
          <div className="dialog-actions">
            <button type="button" autoFocus onClick={() => setConfirmStop(false)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="primary danger"
              onClick={() => {
                setConfirmStop(false);
                void stopAgent().then(() => navigateBack());
              }}
            >
              {t('row.stopAgent')}
            </button>
          </div>
        </Dialog>
      )}
    </SessionSheet>
  );
}
