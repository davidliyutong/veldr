// The session pages: a chat's and a terminal's, the whole screen with no
// other bar. Their bar: back, the agent's mark and the session's title over
// its machine and workspace, then a terminal's switch between the agent's
// preview and its terminal (where it has one, terminal/preview.ts) and Fit
// to phone (while the terminal is larger than the screen, or fitted), and
// the session's "⋯" (SessionMenu.tsx). A preview the hub found a session for
// while the user typed into the terminal is held folded, the switch marked,
// until the user opens it. The chat's view, the terminal's and
// the agent's preview are chunks of their own, loaded under this bar.
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CornerUpLeft, Maximize2, MessageSquareText, Minimize2, SquareTerminal, X } from 'lucide-react';
import { AgentIcon } from '@workspace/session-views/components/AgentIcon';
import { Badge } from '@workspace/ui/Badge';
import { IconButton } from '@workspace/ui/IconButton';
import { deferredView } from '@workspace/ui/States';
import { useApp } from '../app/context.ts';
import { loadWebLocale } from '../app/language.ts';
import { navigate, navigateBack } from '../app/navigation.ts';
import { getLocale, t } from '../i18n/index.ts';
import {
  displayAgentName,
  chatStatus,
  normalizeAgentStatus,
  parseChatState,
  terminalDisplayName,
  type MobileWorkspace,
} from '../model/workspaces.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { useMobileStore } from '../state/mobileStore.ts';
import { CurtainMode, foldPreview, hasPreview, holdPreview, pickCurtainForm, usePreviewForm } from '../terminal/preview.ts';
import { setFitted, terminalViewKey, useTerminalView } from '../terminal/view.ts';
import { AppBar, BackButton, MoreButton } from './AppBar.tsx';
import { Notices } from './Notices.tsx';
import { Page } from './Page.tsx';
import { notConnected } from './reasons.ts';
import { AgentDot } from './rows.tsx';

/** The Markdown renderer's packages, loaded beside a chunk that shows
 * Markdown (a chat's, the agent's preview), so that its text is rendered
 * from its first paint rather than shown as it is while they load. A
 * failure is left to the view, which shows the text as it is and loads them
 * again. */
const withMarkdown = <T,>(chunk: Promise<T>): Promise<T> =>
  Promise.all([
    chunk,
    import('@workspace/session-views/markdown/packages').then((m) => m.loadMarkdownPackages()).catch(() => undefined),
  ]).then(([m]) => m);

/** A chat's view: a chunk of its own, loaded with the web UI's messages
 * and the Markdown renderer when a chat is first shown. */
const ChatPage = deferredView(() =>
  withMarkdown(import('./ChatPage.tsx')).then(async (m) => {
    await m.prepareChatPage(getLocale());
    return m.ChatPage;
  }),
);

/** A terminal's view: a chunk of its own (the terminal emulator and its
 * WebAssembly), loaded with the web UI's messages and the first terminal shown. */
const TerminalScreen = deferredView(() =>
  Promise.all([import('./TerminalScreen.tsx'), loadWebLocale(getLocale()).catch(() => undefined)]).then(([m]) => m.TerminalScreen),
);

/** The agent's preview over a terminal: a chunk of its own (with the
 * conversation view), loaded with the web UI's messages, the Markdown
 * renderer and the first terminal that has one. */
const PreviewCurtain = deferredView(
  () =>
    Promise.all([withMarkdown(import('./TerminalPreview.tsx')), loadWebLocale(getLocale()).catch(() => undefined)]).then(
      ([m]) => m.PreviewCurtain,
    ),
  (status, { machineId, terminal }) => (
    <PreviewStatus machineId={machineId} terminal={terminal}>
      {status}
    </PreviewStatus>
  ),
);

function PreviewStatus({ machineId, terminal, children }: { machineId: string; terminal: string; children: ReactNode }) {
  const form = usePreviewForm(machineId, terminal);
  return form.mode === CurtainMode.Fullscreen ? (
    <div className="m-preview-loading" data-term-overlay="">
      {children}
    </div>
  ) : null;
}

const where = (machineLabel: string | undefined, ws: MobileWorkspace | null | undefined): string =>
  [machineLabel, ws && !ws.isFallback ? ws.title : null].filter(Boolean).join(' · ');

/** The workspace a session is in, of those the home list shows. */
function useWorkspaceOf(workspaces: readonly MobileWorkspace[], machineId: string, match: (ws: MobileWorkspace) => boolean) {
  return workspaces.find((ws) => ws.machineId === machineId && match(ws)) ?? null;
}

/** A refusal as the composer reads one: the hub's code. */
const refused = (code = 'failed') => Object.assign(new Error(code), { code });

/** The longest title a side chat takes from its question. */
const SIDE_TITLE = 80;

/** Opens a side chat of a chat (`/btw`) and shows it as a chat page of its
 * own, with question as its first message (none: empty). Rejects with the
 * hub's code when it did not open or did not get the question. */
export async function openSideChat(ops: MobileOpsClient | null, machineId: string, chatId: string, question: string): Promise<void> {
  if (!ops) throw refused('offline');
  const asked = question.trim();
  const title = asked.replace(/\s+/g, ' ');
  const sideTitle = title.length > SIDE_TITLE ? `${title.slice(0, SIDE_TITLE - 1)}…` : title;
  const reply = await ops.call('chat.side', { machineId, chatId, ...(sideTitle ? { title: sideTitle } : {}) }).promise;
  const made = reply.ok ? parseChatState((reply.result as { chat?: unknown } | undefined)?.chat) : null;
  if (!made) throw refused(reply.error);
  useMobileStore.getState().applyMachineChatStates(machineId, [{ ...made, sideOf: made.sideOf ?? chatId }], false);
  navigate({ page: 'chat', machineId, chatId: made.id });
  if (!asked) return;
  const sent = await ops.call('chat.send', { machineId, chatId: made.id, text: asked }).promise;
  // The side chat is shown with what went wrong; the question stays in the
  // draft it came from.
  if (!sent.ok) throw refused(sent.error);
}

/** A dismissable error banner for the active session page. */
function SessionError({ message, onDismiss }: { readonly message: string | null; readonly onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div className="m-session-error" role="alert">
      <span className="m-session-error-text">{message}</span>
      <IconButton icon={<X aria-hidden />} label={t('banner.dismiss')} onPress={onDismiss} />
    </div>
  );
}

export function ChatSession({
  machineId,
  chatId,
  workspaces,
}: {
  readonly machineId: string;
  readonly chatId: string;
  readonly workspaces: readonly MobileWorkspace[];
}) {
  const { hub, session } = useApp();
  const locale = useMobileStore((s) => s.locale);
  const state = useMobileStore((s) => s.chatStates[machineId]?.[chatId]);
  const readOnly = !!state?.handedOverTo;
  const machine = useMobileStore((s) => s.machines.find((m) => m.id === machineId));
  const ws = useWorkspaceOf(workspaces, machineId, (w) => w.agents.some((a) => a.chatId === chatId));
  const agent = ws?.agents.find((a) => a.chatId === chatId);
  const kind = state?.kind || agent?.agent || '';
  const title = state?.title || agent?.title || (kind ? displayAgentName(kind) : t('chat.title'));
  const status = state ? chatStatus(state) : agent?.status;
  const handleChatSeen = session.handleChatSeen;
  const onSeen = useCallback((seq: number) => handleChatSeen(machineId, chatId, seq), [handleChatSeen, machineId, chatId]);
  // A side chat (`/btw`): the phone has no split, so it is a chat page of
  // its own over this one, and Back returns here.
  const ops = hub.ops;
  const onSideChat = useCallback((question: string) => openSideChat(ops, machineId, chatId, question), [ops, machineId, chatId]);
  const sideOf = state?.sideOf;
  const origin = useMobileStore((s) => (sideOf ? s.chatStates[machineId]?.[sideOf] : undefined));
  const setQueueError = hub.setQueueError;
  useEffect(() => {
    setQueueError(null);
  }, [setQueueError, machineId, chatId]);
  return (
    <Page
      scroll={false}
      className="m-session"
      label={title}
      bar={
        <AppBar
          leading={<BackButton onBack={navigateBack} />}
          title={
            <>
              {status && <AgentDot status={status} />}
              {kind && <AgentIcon kind={kind} />}
              <span className="ellipsis">{title}</span>
              {sideOf &&
                (origin ? (
                  <button
                    type="button"
                    className="m-side-pill"
                    aria-label={t('chat.sideOf', { title: origin.title || t('chat.title') })}
                    onClick={() => navigate({ page: 'chat', machineId, chatId: sideOf })}
                  >
                    <Badge tone="accent">
                      <CornerUpLeft aria-hidden />
                      {t('chat.side')}
                    </Badge>
                  </button>
                ) : (
                  <span className="m-side-pill">
                    <Badge tone="accent">{t('chat.side')}</Badge>
                  </span>
                ))}
            </>
          }
          subtitle={where(machine?.label ?? machineId, ws) || undefined}
          actions={!readOnly && <MoreButton label={t('session.menu')} onOpen={() => navigate({ page: 'sessionMenu' })} />}
          below={<Notices />}
        />
      }
    >
      <SessionError message={hub.queueError} onDismiss={() => hub.setQueueError(null)} />
      <ChatPage
        ops={hub.ops}
        machineId={machineId}
        chatId={chatId}
        locale={locale}
        kind={kind}
        onSeen={onSeen}
        onSideChat={readOnly ? undefined : onSideChat}
      />
    </Page>
  );
}

/** The bar's switch between the agent's preview and its terminal: the
 * curtain's forms (the preview: split where there is room for it, else
 * full; or folded onto the terminal, which no pill covers). It shows where
 * it goes, its hint says what is there, and a mark shows while the preview
 * is held folded (held). */
function PreviewSwitch({
  machineId,
  terminal,
  mode,
  modes,
  held,
}: {
  readonly machineId: string;
  readonly terminal: string;
  readonly mode: CurtainMode;
  readonly modes: readonly CurtainMode[];
  readonly held: boolean;
}) {
  const toPreview = mode === CurtainMode.Cli;
  const open = modes.includes(CurtainMode.Split) ? CurtainMode.Split : CurtainMode.Fullscreen;
  const label = held ? t('preview.ready') : toPreview ? t('preview.preview') : t('preview.terminal');
  return (
    <IconButton
      icon={
        <>
          {toPreview ? <MessageSquareText aria-hidden /> : <SquareTerminal aria-hidden />}
          {held && <span className="m-bar-badge" aria-hidden />}
        </>
      }
      label={label}
      tooltip={held ? undefined : toPreview ? t('preview.previewHint') : t('preview.terminalHint')}
      onPress={() => pickCurtainForm(machineId, terminal, toPreview ? open : CurtainMode.Cli)}
      data-preview-switch={toPreview ? 'preview' : 'terminal'}
      data-held={held || undefined}
    />
  );
}

/** Whether the phone's keyboard is open (app/viewport.ts). */
function keyboardOpen(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.keyboard === 'open';
}

/** Fit to phone, or Restore its size, in the bar: it cannot fit while
 * the phone is not connected. */
function FitButton({
  fitted,
  connected,
  onToggle,
}: {
  readonly fitted: boolean;
  readonly connected: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <IconButton
      icon={fitted ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
      label={fitted ? t('terminal.restoreShort') : t('terminal.fitShort')}
      pressed={fitted}
      disabledReason={!connected && !fitted ? notConnected() : undefined}
      onPress={onToggle}
      data-fit=""
    />
  );
}

export function TerminalSession({
  machineId,
  terminal,
  workspaces,
}: {
  readonly machineId: string;
  readonly terminal: string;
  readonly workspaces: readonly MobileWorkspace[];
}) {
  const { hub } = useApp();
  const rec = useMobileStore((s) => s.terminalRecords[machineId]?.[terminal]);
  const machine = useMobileStore((s) => s.machines.find((m) => m.id === machineId));
  const connected = useMobileStore((s) => s.connectionStatus === 'connected');
  const ws = useWorkspaceOf(
    workspaces,
    machineId,
    (w) => w.agents.some((a) => a.terminal === terminal) || w.terminals.some((x) => x.terminal === terminal),
  );
  const item = ws?.agents.find((a) => a.terminal === terminal) ?? ws?.terminals.find((x) => x.terminal === terminal);
  const agentKind = typeof rec?.agent === 'string' && rec.agent ? rec.agent : undefined;
  const status = agentKind ? normalizeAgentStatus(rec?.agent_status) : undefined;
  const title = item?.title ?? (rec ? terminalDisplayName(rec) : terminal);
  const preview = hasPreview(rec);
  const form = usePreviewForm(machineId, terminal);
  const full = preview && form.mode === CurtainMode.Fullscreen;
  const key = terminalViewKey(machineId, terminal);
  const fitted = useTerminalView((s) => !!s.fitted[key]);
  // The terminal was larger than the screen on this page (once it was, Fit
  // to phone stays in the bar: a keyboard that opens and closes would
  // otherwise take it in and out).
  const [overflowed, setOverflowed] = useState<string | null>(null);
  const overflow = overflowed === key;
  const onOverflow = useCallback((o: boolean) => o && setOverflowed(key), [key]);
  const ops = hub.ops;
  // Entered while the agent waits in the terminal: the terminal and its keys
  // from the first paint (the curtain goes back once the agent goes on).
  const entered = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (entered.current === key || !preview) return;
    entered.current = key;
    if (status === 'blocked' && form.mode !== CurtainMode.Cli) foldPreview(machineId, terminal);
  }, [key, preview, status, form.mode, machineId, terminal]);
  // A session the hub finds while this page shows the terminal alone, the
  // user typing into it (or its keyboard open): the preview does not take
  // the screen from under the user; it is held folded, the bar's switch
  // marked, until the user opens it. One known when the phone first had the
  // terminal's record on the page shows as its form says.
  const typed = useRef<string | null>(null);
  const onTyped = useCallback(() => {
    typed.current = key;
  }, [key]);
  const hadPreview = useRef<{ key: string; preview: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!rec) return;
    const before = hadPreview.current?.key === key ? hadPreview.current.preview : undefined;
    hadPreview.current = { key, preview };
    if (before === false && preview && (typed.current === key || keyboardOpen())) holdPreview(machineId, terminal, true);
  }, [key, rec, preview, machineId, terminal]);
  // A hold lasts while the page shows: entered again, the preview shows as its form says.
  useEffect(() => () => holdPreview(machineId, terminal, false), [machineId, terminal]);
  const setQueueError = hub.setQueueError;
  useEffect(() => {
    setQueueError(null);
  }, [setQueueError, machineId, terminal]);
  return (
    <Page
      scroll={false}
      className="m-session m-terminal-page"
      label={title}
      bar={
        <AppBar
          leading={<BackButton onBack={navigateBack} />}
          title={
            <>
              {status && <AgentDot status={status} />}
              {agentKind ? <AgentIcon kind={agentKind} /> : <SquareTerminal className="m-bar-icon" aria-hidden />}
              <span className="ellipsis">{title}</span>
            </>
          }
          subtitle={where(machine?.label ?? machineId, ws) || undefined}
          actions={
            <>
              {preview && <PreviewSwitch machineId={machineId} terminal={terminal} mode={form.mode} modes={form.modes} held={form.held} />}
              {!full && (fitted || overflow) && (
                <FitButton fitted={fitted} connected={connected} onToggle={() => setFitted(key, !fitted)} />
              )}
              <MoreButton label={t('session.menu')} onOpen={() => navigate({ page: 'sessionMenu' })} />
            </>
          }
          below={<Notices />}
        />
      }
    >
      <SessionError message={hub.queueError} onDismiss={() => hub.setQueueError(null)} />
      {ops && (
        <TerminalScreen
          ops={ops}
          machineId={machineId}
          terminal={terminal}
          title={title}
          connected={connected}
          onError={hub.setQueueError}
          onOverflow={onOverflow}
          onTyped={onTyped}
          keys={!full}
          banner={
            preview && form.folded && status === 'blocked' ? (
              <div className="m-term-banner" role="status" data-preview-blocked="">
                <AgentDot status="blocked" />
                <span className="m-term-banner-text">{t('preview.blocked', { agent: displayAgentName(agentKind) })}</span>
              </div>
            ) : undefined
          }
          overlay={preview ? <PreviewCurtain ops={ops} machineId={machineId} terminal={terminal} /> : undefined}
        />
      )}
    </Page>
  );
}
