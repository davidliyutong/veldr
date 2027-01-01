// @state terminal-recovery-work | Fresh session launch after clearing recovery metadata | terminal restart or access change | deliver startup command even if TerminalView unmounts during layout commit | attach briefly over terminal connection or toast if unavailable | Terminal layout and session
// @state-input write-context | Window access changes retire pending recovery launches
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { t } from '@host/i18n';
import { answer, request, errorText } from '@host/http';
import { workOwner } from '@host/workOwner';
import { agentKind, freshArgv, isSessionIdFor } from '@workspace/client-core/agents';
import { capturePane, paneHandle } from '@workspace/terminal/panes';
import { runningProgram, TermError } from '@workspace/terminal/protocol';
import { shortSessionId, type CandidatesAnswer } from '@workspace/session-views/terminalPreview/sessionChoice';
import { NoticeBar, type NoticeAction } from '@workspace/ui/NoticeBar';
import { openMenuAt } from '@workspace/ui/contextMenu';
import { showToast } from '@workspace/ui/toast';

const recoveryWork = workOwner<string, void, string>({ maxSettled: 0 });

export const RecoveryNotice = memo(function RecoveryNotice({ m, terminal }: { m: string; terminal: string }) {
  const [dismissed, dismiss] = useState<string>();
  const recoveryKey = useTerms((s) => {
    const r = s.machines[m]?.terminals[terminal];
    const program = runningProgram(r);
    if (!program || r?.agent) return '';
    const layout = s.layouts[m];
    const found = layout && L.findLeaf(layout, terminal);
    const leaf = found && L.isTerminalLeaf(found) ? found : undefined;
    if (leaf?.resume) return '';
    const kind = typeof leaf?.recover === 'string' ? leaf.recover : '';
    const session = typeof leaf?.session === 'string' ? leaf.session : '';
    const before = typeof leaf?.before === 'string' ? leaf.before : '';
    const restored = r?.restored_shell ? '1' : '';
    const fgBusy = program.foreground !== undefined && program.foreground !== program.pid ? '1' : '';
    if (!kind && !restored && (!before || before === terminal)) return '';
    const dir = kind ? (terms.directory(m, terminal) ?? '') : '';
    return JSON.stringify([program.pid, program.started ?? null, fgBusy, kind, session, before, restored, dir]);
  });
  const parsed = useMemo(() => {
    if (!recoveryKey) return undefined;
    const [pid, started, fgBusy, kind, session, before, restored, dir] = JSON.parse(recoveryKey) as [
      number,
      number | null,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    return {
      pid,
      started: started ?? undefined,
      fgBusy: fgBusy === '1',
      kind: kind || undefined,
      session: session || undefined,
      before: before || undefined,
      restored: restored === '1',
      dir: dir || undefined,
    };
  }, [recoveryKey]);
  const owner = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const kind = parsed?.kind;
  const key = parsed ? JSON.stringify([m, terminal, parsed.pid, parsed.started, kind, parsed.session]) : '';
  const loading = useRef<AbortController>(undefined);
  useEffect(() => {
    setBusy(false);
    return () => loading.current?.abort();
  }, [key]);
  if (!parsed || dismissed === key) return null;
  const close = () => dismiss(key);
  const agent = agentKind(kind);
  if (!kind || !agent?.resumeById) {
    if (!parsed.restored && (!parsed.before || parsed.before === terminal)) return null;
    return <NoticeBar data-terminal-recovery="" text={t('terminals.recoveredShell')} onDismiss={close} />;
  }
  if (parsed.fgBusy) return null;
  const cwd = parsed.dir;
  const choose = async () => {
    const anchor = owner.current;
    if (!anchor || !cwd || busy) return;
    const guard = terms.guardProgram(m, terminal);
    const controller = new AbortController();
    loading.current = controller;
    const current = () => !controller.signal.aborted && owner.current === anchor && guard() && cwd === terms.directory(m, terminal);
    setBusy(true);
    try {
      const params = new URLSearchParams({ kind, cwd });
      const result = await answer<CandidatesAnswer>(
        await request(`/api/m/${encodeURIComponent(m)}/p/agents/candidates?${params}`, { signal: controller.signal, cache: 'no-store' }),
      );
      if (!current() || result.kind !== kind) return;
      const items = result.candidates
        .filter((c) => isSessionIdFor(kind, c.id))
        .map((c) => ({
          label: c.title || shortSessionId(c.id),
          hint: c.title ? shortSessionId(c.id) : undefined,
          run: () => {
            if (current()) terms.requestResume(m, terminal, { kind, id: c.id });
          },
        }));
      if (items.length) openMenuAt(anchor, items);
      else showToast(t('terminals.noSessions'));
    } catch (e) {
      if (current()) showToast(errorText(e), 'error');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const fresh = async () => {
    const argv = freshArgv(kind);
    const pane = capturePane(m, terminal);
    const current = terms.guardProgram(m, terminal);
    if (!argv || !pane()?.canSend?.()) return;
    await recoveryWork.run(
      `${m}\0${terminal}`,
      async () => {
        const claim = await terms.mutateReported(
          m,
          (l) =>
            L.mapTerminals(l, (x) => {
              if (x.terminal !== terminal || x.recover !== kind) return x;
              const { recover, session, ...rest } = x;
              return rest;
            }),
          (l) => {
            const next = L.findLeaf(l, terminal);
            return !!next && L.isTerminalLeaf(next) && next.recover === undefined && next.resume === undefined;
          },
        );
        if (claim !== 'committed') return;
        const command = argv.join(' ') + '\r';
        if (!current() || cwd !== terms.directory(m, terminal)) {
          showToast(t('terminals.attachFailed', { error: errorText(new TermError('unavailable')) }), 'error');
          return;
        }
        const live = pane()?.canSend?.() ? pane() : paneHandle(m, terminal);
        if (live?.canSend?.()) {
          live.type(command);
          return;
        }
        // TerminalView unmounted during mutateReported after recover/session were
        // already cleared: deliver the startup command directly over the terminal
        // connection (or surface an error toast if the terminal is unavailable).
        const rec = terms.terminal(m, terminal);
        const cols = typeof rec?.cols === 'number' && rec.cols > 0 ? rec.cols : 80;
        const rows = typeof rec?.rows === 'number' && rec.rows > 0 ? rec.rows : 24;
        let stream: number | undefined;
        try {
          stream = await terms.connection.attach(
            { machine: m, terminal, cols, rows, history: 0, observe: false },
            { output() {}, closed() {} },
          );
          if (current() && cwd === terms.directory(m, terminal)) {
            terms.connection.write(stream, new TextEncoder().encode(command));
          } else {
            showToast(t('terminals.attachFailed', { error: errorText(new TermError('unavailable')) }), 'error');
          }
        } catch (e) {
          showToast(t('terminals.attachFailed', { error: errorText(e) }), 'error');
        } finally {
          if (stream !== undefined) terms.connection.detach(stream);
        }
      },
      { retain: 'none' },
    );
  };
  const actions: NoticeAction[] = [];
  const id = parsed.session;
  if (isSessionIdFor(kind, id))
    actions.push({
      label: t('terminals.resumeLast', { id: shortSessionId(id) }),
      primary: true,
      'data-action': 'resume-last',
      onPress: () => terms.requestResume(m, terminal, { kind, id }),
    });
  if (cwd)
    actions.push({
      label: t('terminals.chooseSession'),
      onPress: () => void choose(),
      disabledReason: busy ? 'running' : undefined,
      'data-action': 'choose-session',
    });
  if (agent.start?.length)
    actions.push({ label: t('terminals.freshSession'), onPress: () => void fresh(), 'data-action': 'fresh-session' });
  return (
    <div ref={owner}>
      <NoticeBar data-terminal-recovery="" text={t('terminals.recoverAgent', { agent: agent.title })} actions={actions} onDismiss={close} />
    </div>
  );
});
