// What a browser pane says of the agents and its page, under its address
// (the browser plugin draws it through CollabLinkService;
// docs/features/48-agent-browser-cdp.md):
//
// - While an agent drives the page (it acted on it with browser_act less
//   than DRIVE_MS ago, as this page heard, and its session still runs): who,
//   that a click or a key on the page takes it over, and Take Over (the
//   hub's explicit takeover) and Stop (its chat's agent ends: asked first
//   while it works, the guards' third tier). Both are on the notice, not in
//   a menu: they are what the user reaches for while an agent acts.
// - Once the user took it over: that agents act on it no more, and Give
//   Back.
// - Nothing otherwise, nor while the plugin is off.
import { useEffect, useState } from 'react';
import { Hand } from 'lucide-react';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { AgentNotice, NoticeBar, showToast } from '../../ui';
import { usePluginOn } from '../registry';
import { collabErrorText, giveBackView, stopAgent, takeOverView, useCollab, type CollabSession } from './api';
import { agentName, atWork } from './agents';
import { COLLAB_PLUGIN } from './constants';

/** How long after an agent's last action on a page it is said to drive it:
 * an agent thinks between its actions, and a page it left is the user's. */
export const DRIVE_MS = 2 * 60_000;

/** Whether a session may still act: a chat's agent that runs, another
 * client's session not closed. */
const live = (s: CollabSession): boolean => (s.chat ? !!s.running : (s.state ?? s.status) !== 'closed');

export function BrowserAgentNotice({ viewId }: { viewId: string }) {
  const on = usePluginOn(COLLAB_PLUGIN);
  const taken = useCollab((s) => !!s.takeovers[viewId]);
  const drive = useCollab((s) => s.drives[viewId]);
  const session = useCollab((s) => (drive ? s.sessions.find((x) => x.sessionId === drive.sessionId) : undefined));
  const viewOnly = useStore((s) => s.viewOnly);
  const [busy, setBusy] = useState(false);
  // Drawn again when the drive is over.
  const [, setTick] = useState(0);
  const left = drive ? drive.at + DRIVE_MS - Date.now() : 0;
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setTick((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [drive?.at, left > 0]);

  if (!on) return null;
  const run = (f: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    f()
      .catch((e: unknown) => showToast(collabErrorText(e), 'error'))
      .finally(() => setBusy(false));
  };
  const why = viewOnly ? ('viewOnly' as const) : busy ? ('running' as const) : undefined;

  if (taken) {
    return (
      <NoticeBar
        tone="neutral"
        icon={Hand}
        text={t('collab.takeover.paneNotice')}
        actions={[
          {
            label: t('collab.takeover.giveBack'),
            onPress: () => run(() => giveBackView(viewId)),
            disabledReason: why,
            'data-collab-give-back': viewId,
          },
        ]}
        data-notice="taken-over"
      />
    );
  }
  if (!drive || left <= 0 || !session || !live(session)) return null;
  const name = agentName(session);
  const stop =
    session.chat && session.running
      ? () =>
          run(async () => {
            if (atWork(session)) {
              const ok = await confirmDialog({
                title: t('collab.agents.stopTitle', { name }),
                message: t('collab.agents.stopWorking', { name }),
                confirm: t('collab.agents.stop'),
                danger: true,
              });
              if (!ok) return;
            }
            await stopAgent(session.nodeId, session.sessionId);
          })
      : undefined;
  return (
    <AgentNotice
      agent={name}
      text={t('collab.takeover.drives', { agent: name })}
      onTakeOver={() => run(() => takeOverView(viewId))}
      onStop={stop}
      disabledReason={why}
    />
  );
}
