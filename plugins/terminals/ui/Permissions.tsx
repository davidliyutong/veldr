import { useWindow } from '@workspace/ui/window';
// The macOS permissions of the settings (the Terminal page's Permissions
// group; the desktop app on macOS only), a row for each: whether terminals
// (their terminal service's program: the built-in one's veldr-holder, or
// herdr-core) and the app have it, as the hub finds them, read again whenever
// the window comes back to the front, as it does from System Settings; a
// button for System Settings at the list, with the programs to drag into it;
// and, while one of them lacks Full Disk Access, what to restart once it is
// turned on, with that action (Accessibility applies to running programs).

import { useEffect, useRef, useState } from 'react';
import { APP_NAME, HOLDER_BIN } from '@workspace/client-core/brand';
import { machineControl, useCoreBusy } from '@host/machineControl';
import { fetchPrivacy, missing, relaunchApp, type Access, type Permission, type PrivacyState } from './privacyApi';
import { host } from '@host/desktop';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { disabledTriggerProps, type DisabledReason } from '@workspace/ui/disabled';
import { Tooltip } from '@workspace/ui/Tooltip';
import { SettingItem } from '@host/settingItem';

/** Whether a settings search finds the rows. */
export function permissionsMatch(q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const text = [
    t('fda.title'),
    t('fda.desc'),
    t('accessibility.title'),
    t('accessibility.desc'),
    t('settings.group.permissions'),
    HOLDER_BIN,
    'herdr-core',
  ]
    .join(' ')
    .toLowerCase();
  return words.length > 0 && words.every((w) => text.includes(w));
}

const dot: Record<Access, string> = {
  granted: 'ms-ready',
  denied: 'ms-auth_required',
  unknown: '',
};

function AccessState({ a }: { a?: Access }) {
  return (
    <span className="permission-state" data-access={a ?? ''}>
      <span className={`mstatus ${a ? dot[a] : ''}`} />
      {a ? t(`permissions.${a}`) : '…'}
    </span>
  );
}

export function Permissions() {
  const m = useStore((s) => s.order.find((id) => s.machines[id]?.kind === 'local'));
  return host().privacy.available && m ? <PermissionRows key={m} m={m} /> : null;
}

function PermissionRows({ m }: { m: string }) {
  const window = useWindow();

  const ready = useStore((s) => s.machines[m]?.status === 'ready');
  const busy = useCoreBusy(m);
  const [state, setState] = useState<PrivacyState>();
  // Bumped to read the state again after a restart.
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    let current: AbortController | undefined;
    const load = () => {
      current?.abort();
      const { signal } = (current = new AbortController());
      void fetchPrivacy(m, signal).then((p) => {
        if (!signal.aborted) setState(p);
      });
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      current?.abort();
      window.removeEventListener('focus', load);
    };
  }, [m, ready, asked]);

  const program = programOf(state);
  const terminalsDenied = state?.fullDiskAccess.terminals === 'denied';
  const appDenied = state?.fullDiskAccess.app === 'denied';
  // Why the terminal service cannot be restarted now.
  const restartReason: DisabledReason | undefined = !ready ? 'offline' : busy ? 'running' : undefined;
  const restart = async () => {
    await machineControl.restartCore(m);
    setAsked((n) => n + 1);
  };
  return (
    <>
      <h4 className="settings-group">{t('settings.group.permissions')}</h4>
      <PermissionRow permission="fullDiskAccess" title={t('fda.title')} description={t('fda.desc')} app={t('fda.files')} state={state}>
        {(terminalsDenied || appDenied) && (
          <div className="permission-after">
            {terminalsDenied && <div className="setting-desc">{t('fda.afterTerminals', { program })}</div>}
            {appDenied && <div className="setting-desc">{t('fda.afterFiles', { app: APP_NAME })}</div>}
            <div className="permission-actions">
              {terminalsDenied && (
                <Tooltip disabledReason={restartReason}>
                  <button type="button" onClick={() => void restart()} {...disabledTriggerProps(restartReason)}>
                    {t('menu.restartCore')}
                  </button>
                </Tooltip>
              )}
              {appDenied && (
                <button type="button" onClick={() => void relaunchApp()}>
                  {t('fda.relaunch')}
                </button>
              )}
            </div>
          </div>
        )}
      </PermissionRow>
      <PermissionRow
        permission="accessibility"
        title={t('accessibility.title')}
        description={t('accessibility.desc')}
        app={t('accessibility.app')}
        state={state}
      />
    </>
  );
}

/** The program macOS grants the terminals' permissions to (the hub names its
 * path); before the hub answered, the built-in core's. */
const programOf = (state: PrivacyState | undefined) => (state?.hc ? state.hc.slice(state.hc.lastIndexOf('/') + 1) : HOLDER_BIN);

function PermissionRow({
  permission,
  title,
  description,
  app,
  state,
  children,
}: {
  permission: Permission;
  title: string;
  description: string;
  /** What of the app needs it. */
  app: string;
  state?: PrivacyState;
  children?: React.ReactNode;
}) {
  const shown = useStore((s) => s.settingsTab?.view.row === permission);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown) row.current?.scrollIntoView?.({ block: 'center' });
  }, [shown]);
  const programs = state && missing(state, permission);
  return (
    <SettingItem
      data-key={permission}
      ref={row}
      title={title}
      description={description}
      wide={
        <>
          <div className="permission-access">
            <span>{t('permissions.terminals')}</span>
            <Tooltip content={state?.hc || undefined}>
              <code>{programOf(state)}</code>
            </Tooltip>
            <AccessState a={state?.[permission].terminals} />
            <span>{app}</span>
            <code>{APP_NAME}</code>
            <AccessState a={state?.[permission].app} />
          </div>
          {!!programs?.length && <div className="setting-desc">{t('permissions.howTo')}</div>}
          {programs && (
            <div className="permission-actions">
              <button type="button" onClick={() => host().privacy.grant({ permission, programs })}>
                {programs.length ? t('permissions.grant') : t('permissions.open')}
              </button>
            </div>
          )}
        </>
      }
    >
      {children}
    </SettingItem>
  );
}
