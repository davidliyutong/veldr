// A session page's "⋯": its actions in the kit's menu sheet from the
// screen's foot (packages/ui/src/ui/MenuSheet.tsx), over the page, which stays as
// it is. A chat's: stop its turn. A terminal's: paste, copy its screen's
// text, its text size, fit it to the phone or give it back its size, end it
// (asked first). A row of the home list held (or its "⋯"): open it, select
// it with others, a permission's every option, stop a chat's turn, mark a
// finished one seen, end a terminal (asked first), copy its title and
// folder. An action that cannot run says why under it. A press beside the
// sheet, or back, closes it.
import { choiceKind, optionDecisions } from '../model/approvals.ts';
import { useMemo, useState, type ReactNode } from 'react';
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
import { Dialog } from '@workspace/ui/Dialog';
import { MenuSheet, type SheetItem } from '@workspace/ui/MenuSheet';
import { capturePane, paneHandle } from '@workspace/terminal/panes';
import { Segmented } from '@workspace/ui/Segmented';
import { setAppearance, useAppearance, type TerminalFontSize } from '../app/appearance.ts';
import { useApp, useConnectionId } from '../app/context.ts';
import { agentAtWork, chatRunning, type ChatTarget, type TerminalTarget } from '../app/batch.ts';
import type { MobileOpParams } from '../ops/index.ts';
import { navigateBack } from '../app/navigation.ts';
import { startSelecting } from '../app/selectMode.ts';
import { t } from '../i18n/index.ts';
import type { RowTarget } from '../app/nav.ts';
import type { MobileWorkspace } from '../model/workspaces.ts';
import { useMobileStore, type AttentionInboxItem, type MobileAppState } from '../state/mobileStore.ts';
import { setFitted, terminalViewKey, useTerminalView } from '../terminal/view.ts';
import { errorText } from './errorText.ts';
import { unlessConnected } from './reasons.ts';
import './sheet.css';

/** A session's actions in the sheet, closed by going back (the sheet is an
 * entry of the history); its rows are the page's. */
export function SessionSheet({
  title,
  actions,
  children,
}: {
  readonly title: string;
  readonly actions: readonly SheetItem[];
  readonly children?: ReactNode;
}) {
  return (
    <MenuSheet title={title} items={actions} onClose={navigateBack} className="m-sheet" listClassName="m-rows">
      {children}
    </MenuSheet>
  );
}

// A command and its feedback belong to the link that showed the action.
// Undo can outlive the sheet, never that link.
function useCommands() {
  const { hub } = useApp();
  const link = useConnectionId(hub.ops);
  const connected = useMobileStore((s) => s.connectionStatus === 'connected') && link !== null;
  const current = () => link !== null && link === hub.ops.connectionId;
  async function send<K extends 'chat.cancel' | 'chat.close' | 'chat.archive' | 'chat.unarchive' | 'terminal.kill'>(
    op: K,
    params: MobileOpParams[K],
  ) {
    if (!current()) return false;
    try {
      const reply = await hub.ops.call(op, params).promise;
      if (!current()) return false;
      if (reply.ok) return true;
      hub.setQueueError(errorText(reply.error ?? 'failed'));
    } catch (err) {
      if (current()) hub.setQueueError(errorText(err));
    }
    return false;
  }
  return { link, connected, current, send };
}

type Commands = ReturnType<typeof useCommands>;

function stopAction(commands: Commands, machineId: string, chatId: string, running: boolean): SheetItem {
  return {
    id: 'stop',
    icon: <Square />,
    label: t('session.stop'),
    disabledReason: running ? unlessConnected(commands.connected) : { text: t('session.stopIdle') },
    run: () => void commands.send('chat.cancel', { machineId, chatId }),
  };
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
  const commands = useCommands();
  const running = useMobileStore((s) => chatRunning(s.chatStates[machineId]?.[chatId]));
  return <SessionSheet title={title} actions={[stopAction(commands, machineId, chatId, running)]} />;
}

// A terminal or chat can be replaced at the same address while the
// question is open. Keep one question, bound to the original program.
function useEndAction(commands: Commands, target: TerminalTarget | ChatTarget | undefined) {
  const machineId = target?.machineId;
  const chatId = target && 'chatId' in target ? target.chatId : undefined;
  const terminal = target && 'terminal' in target ? target.terminal : undefined;
  const identify = (s: MobileAppState) => {
    if (!machineId) return;
    if (chatId) return s.chatStates[machineId]?.[chatId]?.sessionId;
    const record = terminal && s.terminalRecords[machineId]?.[terminal];
    return record ? JSON.stringify([record.pid, record.created_ms, record.state]) : undefined;
  };
  const identity = useMobileStore(identify);
  const owner = useMemo(() => Symbol(), [commands.link, machineId, chatId, terminal, identity]);
  const [question, setQuestion] = useState<symbol>();
  if (!target) return {};
  const { title } = target;
  const term = 'terminal' in target;
  const stop = async () => {
    if (term) {
      if (await commands.send('terminal.kill', { machineId: target.machineId, terminal: target.terminal })) {
        useMobileStore.getState().showUndo({ text: t('row.ended', { title }) });
      }
    } else {
      await commands.send('chat.close', { machineId: target.machineId, chatId: target.chatId });
    }
  };
  const label = t(term ? 'row.endTerminal' : 'row.stopAgent');
  const action: SheetItem = {
    id: term ? 'end' : 'close',
    icon: term ? <CircleX /> : <Power />,
    label,
    detail: t(term ? 'row.endTerminalHint' : 'row.stopAgentHint'),
    disabledReason: unlessConnected(commands.connected),
    run: () => {
      if (!term && !target.running) return stop();
      setQuestion(owner);
      return false;
    },
  };
  const cancel = () => setQuestion(undefined);
  const confirm = () => {
    cancel();
    const state = useMobileStore.getState();
    if (!commands.current() || identity !== identify(state)) return;
    const { nav } = state;
    if (term) navigateBack();
    void stop().then(() => {
      if (!term && commands.current() && useMobileStore.getState().nav === nav) navigateBack();
    });
  };
  const dialog = question === owner && commands.connected && (
    <Dialog
      title={t(term ? 'row.endTerminalTitle' : 'row.stopAgentTitle', { title })}
      onCancel={cancel}
      data-dialog={term ? 'end-terminal' : 'stop-agent'}
    >
      <div className="dialog-body">
        {term
          ? [t('row.endTerminalBody'), target.atWork ? t('row.endTerminalAgent') : ''].filter(Boolean).join(' ')
          : t('row.stopAgentBody')}
      </div>
      <div className="dialog-actions">
        <button type="button" autoFocus onClick={cancel}>
          {t('dialog.cancel')}
        </button>
        <button type="button" className="primary danger" onClick={confirm}>
          {label}
        </button>
      </div>
    </Dialog>
  );
  return { action, dialog };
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
  const commands = useCommands();
  const { connected } = commands;
  const font = useAppearance((s) => s.appearance.terminalFont);
  const key = terminalViewKey(machineId, terminal);
  const fitted = useTerminalView((s) => !!s.fitted[key]);
  const atWork = useMobileStore((s) => agentAtWork(s.terminalRecords[machineId]?.[terminal]?.agent_status));
  const { meta, copy } = useCopyAction();
  const [pasted, setPasted] = useState<'failed' | null>(null);
  const end = useEndAction(commands, { machineId, terminal, title, atWork });
  const actions: SheetItem[] = [
    {
      id: 'paste',
      icon: <ClipboardPaste />,
      label: t('session.paste'),
      detail: pasted === 'failed' ? t('terminal.pasteFailed') : undefined,
      disabledReason: unlessConnected(connected),
      run: async () => {
        try {
          const target = capturePane(machineId, terminal);
          const text = await navigator.clipboard.readText();
          if (text && commands.current()) target()?.paste(text);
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
      detail: meta('copy'),
      run: () => copy('copy', paneHandle(machineId, terminal)?.screenText() ?? ''),
    },
    fitted
      ? {
          id: 'restore',
          icon: <Minimize2 />,
          label: t('terminal.restoreSize'),
          detail: t('terminal.restoreSizeHint'),
          run: () => setFitted(key, false),
        }
      : {
          id: 'fit',
          icon: <Maximize2 />,
          label: t('terminal.fitPhone'),
          detail: t('terminal.fitPhoneHint'),
          disabledReason: unlessConnected(connected),
          run: () => setFitted(key, true),
        },
    end.action!,
  ];
  return (
    <SessionSheet title={title} actions={actions}>
      {end.dialog}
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
const optionLabel = (o: { readonly optionId: string; readonly kind: string; readonly name?: string }): string => {
  const kind = choiceKind(o);
  return o.name || (kind ? t(('permission.' + kind) as 'permission.allow_once') : o.kind);
};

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
  const commands = useCommands();
  const { connected, send } = commands;
  const { machineId, chatId, terminal } = target;
  const chat = useMobileStore((s) => (chatId ? s.chatStates[machineId]?.[chatId] : undefined));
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
  const running = chatRunning(chat);
  const end = useEndAction(
    commands,
    chatId
      ? chat && chat.state !== 'closed'
        ? { machineId, chatId, title, running }
        : undefined
      : terminal
        ? { machineId, terminal, title, atWork: agentAtWork(agent?.status) }
        : undefined,
  );
  const archive = async () => {
    if (!chatId || !(await send('chat.archive', { machineId, chatId }))) return;
    useMobileStore.getState().showUndo({
      text: t('row.archived', { title }),
      undo: () => void send('chat.unarchive', { machineId, chatId }),
    });
  };
  const actions: SheetItem[] = [
    {
      id: 'open',
      icon: <ExternalLink />,
      label: t('row.open'),
      // The sheet leaves first: the page opens over the home list.
      run: () => {
        navigateBack();
        if (chatId) hub.openChatSession(machineId, chatId);
        else if (terminal) hub.openTerminalSession(machineId, terminal);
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
        navigateBack();
        startSelecting(list, rowKey);
        return false;
      },
    });
  }
  // A permission: each of its options, as the chat's card offers them.
  if (item?.kind === 'approval' && item.approval) {
    const options = item.approval.options ?? [];
    const decisions = optionDecisions(options);
    const answers =
      options.length > 0
        ? options
            .filter((o) => decisions.get(o.optionId))
            .map((o) => ({
              id: `option:${o.optionId}`,
              label: optionLabel(o),
              allow: decisions.get(o.optionId) === 'approve',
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
        disabledReason: unlessConnected(connected),
        run: () => session.handleQuickApproval(item, a.allow ? 'approve' : 'deny', a.optionId),
      });
    }
  }
  if (chatId) actions.push(stopAction(commands, machineId, chatId, running));
  if (end.action) actions.push(end.action);
  if (chatId) {
    // Archiving a chat no pane shows: put back with Undo.
    if (chat && agent && !agent.inPane) {
      actions.push({
        id: 'archive',
        icon: <Archive />,
        label: t('row.archive'),
        disabledReason: unlessConnected(connected),
        run: archive,
      });
    }
    if (agent?.status === 'done' && agent.seq !== undefined) {
      const seq = agent.seq;
      actions.push({ id: 'seen', icon: <Eye />, label: t('row.markSeen'), run: () => session.handleChatSeen(machineId, chatId, seq) });
    }
  }
  actions.push({
    id: 'copyTitle',
    icon: <ClipboardCopy />,
    label: t('row.copyTitle'),
    detail: meta('copyTitle'),
    run: () => copy('copyTitle', title),
  });
  if (folder) {
    actions.push({
      id: 'copyFolder',
      icon: <Folder />,
      label: t('row.copyFolder'),
      detail: meta('copyFolder') ?? folder,
      run: () => copy('copyFolder', folder),
    });
  }
  return (
    <SessionSheet title={title} actions={actions}>
      {end.dialog}
    </SessionSheet>
  );
}
