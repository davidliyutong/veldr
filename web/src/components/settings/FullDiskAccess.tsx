// The Full Disk Access row of the settings (the Terminal page's Permissions
// group; the desktop app on macOS only): whether terminals (their terminal
// service's program: the built-in one's pty-holder, or herdr-core) and the
// file browser and VS Code (the app) have it, as the hub finds them, read
// again whenever the window comes back to the front, as it does from System
// Settings; buttons for System Settings at the list and for that program in
// Finder, and, while one of them lacks it, what to restart once it is
// turned on, with that action.

import { useEffect, useRef, useState } from 'react';
import { APP_NAME } from '../../brand';
import { actions } from '../../actions';
import { FDA_ROW, fetchPrivacy, relaunchApp, type Access, type PrivacyState } from '../../fullDiskAccess';
import { host, type FullDiskAccessPort } from '../../host';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { disabledTriggerProps, Tooltip, type DisabledReason } from '../../ui';
import { SettingItem } from './SettingItem';

/** Whether a settings search finds the row. */
export function fullDiskAccessMatches(q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [t('fda.title'), t('fda.desc'), t('settings.group.permissions'), 'pty-holder', 'herdr-core'].join(' ').toLowerCase();
  return words.length > 0 && words.every((w) => text.includes(w));
}

const dot: Record<Access, string> = { granted: 'ms-ready', denied: 'ms-auth_required', unknown: '' };

function AccessState({ a }: { a?: Access }) {
  return (
    <span className="fda-state" data-access={a ?? ''}>
      <span className={`mstatus ${a ? dot[a] : ''}`} />
      {a ? t(`fda.${a}`) : '…'}
    </span>
  );
}

export function FullDiskAccess({ viewOnly }: { viewOnly: boolean }) {
  const m = useStore((s) => s.order.find((id) => s.machines[id]?.kind === 'local'));
  const privacy = host().fullDiskAccess;
  return privacy.available && m ? <FullDiskAccessRow m={m} privacy={privacy} viewOnly={viewOnly} /> : null;
}

function FullDiskAccessRow({ m, privacy, viewOnly }: { m: string; privacy: FullDiskAccessPort; viewOnly: boolean }) {
  const ready = useStore((s) => s.machines[m]?.status === 'ready');
  const busy = useStore((s) => s.hcBusy[m] === true);
  const shown = useStore((s) => s.settingsTab?.view.row === FDA_ROW);
  const [state, setState] = useState<PrivacyState>();
  // Bumped to read the state again after a restart.
  const [asked, setAsked] = useState(0);
  const row = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    const load = () => void fetchPrivacy(m).then((p) => live && setState(p));
    load();
    window.addEventListener('focus', load);
    return () => {
      live = false;
      window.removeEventListener('focus', load);
    };
  }, [m, ready, asked]);
  useEffect(() => {
    if (shown) row.current?.scrollIntoView?.({ block: 'center' });
  }, [shown]);

  const granted = state?.terminals === 'granted' && state.files === 'granted';
  // The program macOS grants the terminals' access to (the hub names its
  // path); before the hub answered, the built-in core's.
  const program = state?.hc ? state.hc.slice(state.hc.lastIndexOf('/') + 1) : 'pty-holder';
  // A node of an earlier release names herdr-core's path and no kind.
  const kind = state?.kind ?? (state?.hc ? 'herdr-core' : 'internal');
  const terminalsDenied = state?.terminals === 'denied';
  const filesDenied = state?.files === 'denied';
  // Why the terminal service cannot be restarted now.
  const restartReason: DisabledReason | undefined = viewOnly ? 'viewOnly' : !ready ? 'offline' : busy ? 'running' : undefined;
  const restart = async () => {
    await actions.terminalCore(m, 'restart');
    setAsked((n) => n + 1);
  };
  return (
    <>
      <h4 className="settings-group">{t('settings.group.permissions')}</h4>
      <SettingItem
        data-key={FDA_ROW}
        ref={row}
        title={t('fda.title')}
        description={t('fda.desc')}
        wide={
          <>
            <div className="fda-access">
              <span>{t('fda.terminals')}</span>
              <Tooltip content={state?.hc || undefined}>
                <code>{program}</code>
              </Tooltip>
              <AccessState a={state?.terminals} />
              <span>{t('fda.files')}</span>
              <code>{APP_NAME}</code>
              <AccessState a={state?.files} />
            </div>
            {!granted && <div className="setting-desc">{t('fda.howTo', { app: APP_NAME, program })}</div>}
            <div className="fda-actions">
              <button type="button" onClick={() => privacy.openFullDiskAccess()}>
                {t('fda.open')}
              </button>
              {state?.terminals !== 'granted' && (
                <button type="button" onClick={() => privacy.revealTerminalCore(kind)}>
                  {t('fda.reveal', { program })}
                </button>
              )}
            </div>
          </>
        }
      >
        {(terminalsDenied || filesDenied) && (
          <div className="fda-after">
            {terminalsDenied && <div className="setting-desc">{t('fda.afterTerminals', { program })}</div>}
            {filesDenied && <div className="setting-desc">{t('fda.afterFiles', { app: APP_NAME })}</div>}
            <div className="fda-actions">
              {terminalsDenied && (
                <Tooltip disabledReason={restartReason}>
                  <button type="button" onClick={() => void restart()} {...disabledTriggerProps(restartReason)}>
                    {t('menu.restartCore')}
                  </button>
                </Tooltip>
              )}
              {filesDenied && (
                <button type="button" onClick={() => void relaunchApp()}>
                  {t('fda.relaunch')}
                </button>
              )}
            </div>
          </div>
        )}
      </SettingItem>
    </>
  );
}
