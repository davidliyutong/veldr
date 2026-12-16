// @state layout-sharing | Current desktop window, machine and workspace | identity, connection, visibility or workspace change | require a new launch and native confirmation | retire the grant and discard pending replies | Desktop main document and authenticated session
// @state-input window-access | An identity change ends the active delegation
// @state-input terminal-layout | Workspace changes end sharing and in-workspace edits invalidate the target
import { useLayoutEffect, useState } from 'react';
import { useAccess } from '../platform/access';
import { host } from '../host';
import { inspectionAllowed, type InspectionReply, type InspectionGrant } from '@workspace/desktop-contract';
import { t } from '../i18n';
import { useStore } from '../state/store';
import { terms, useTerms } from '../state/terms';
import { Dialog } from '@workspace/ui/Dialog';
import { NoticeBar } from '@workspace/ui/NoticeBar';
import { canInspect, windowInspector } from '../workbench/inspection';
import { inspectionState, watchInspectionFocus, watchInspectionPanels, watchInspectionPlugins } from '../workbench/inspectionState';

type Notice =
  | { kind: 'hidden' }
  | { kind: 'offer'; ready: boolean; review: () => void; stop: () => void }
  | { kind: 'checking'; stop: () => void }
  | { kind: 'active'; grant: Exclude<InspectionGrant, false>; machine: string; preview: () => void; stop: () => void; snapshot?: string };

function describeSharing({ grant, machine }: Extract<Notice, { kind: 'active' }>) {
  const lines = [t(inspectionAllowed(grant, 'performance.sample') ? 'inspection.activeTiming' : 'inspection.active')];
  if (grant.pluginSwitch) {
    const { id: plugin, scope, enabled } = grant.pluginSwitch;
    if (scope === 'machine')
      lines.push(
        t(enabled === null ? 'inspection.inheritApproved' : enabled ? 'inspection.machineOnApproved' : 'inspection.machineOffApproved', {
          plugin,
          machine,
        }),
      );
    else lines.push(t(enabled ? 'inspection.switchOnApproved' : 'inspection.switchOffApproved', { plugin }));
  }
  if (inspectionAllowed(grant, 'panes.activity')) lines.push(t('inspection.activityApproved'));
  if (inspectionAllowed(grant, 'plugins.list')) lines.push(t('inspection.pluginsApproved'));
  if (inspectionAllowed(grant, 'sidebar.show')) lines.push(t('inspection.sidebarApproved'));
  if (inspectionAllowed(grant, 'window.capture')) lines.push(t('inspection.captureApproved'));
  return lines.join(' ');
}

export function LayoutNotice() {
  const port = host().inspection;
  const [notice, setNotice] = useState<Notice>({ kind: 'hidden' });
  const phase = notice.kind;
  useLayoutEffect(() => {
    if (phase !== 'offer') return;
    // The focused tab can already be visible while its layout is in flight.
    // Offer review only once the current workspace has a settled revision.
    const update = () => {
      const source = inspectionState('desktop');
      const ready = !!source && canInspect(source);
      setNotice((n) => (n.kind === 'offer' && n.ready !== ready ? { ...n, ready } : n));
    };
    const off = [useStore.subscribe(update), useAccess.subscribe(update), useTerms.subscribe(update), terms.onLayoutSettled(update)];
    update();
    return () => {
      for (const dispose of off) dispose();
    };
  }, [phase]);
  useLayoutEffect(() => {
    setNotice({ kind: 'hidden' });
    if (!port) return;
    let disposed = false;
    let ended = false;
    let release: (() => void) | undefined;
    const finish = () => {
      if (ended) return;
      ended = true;
      window.clearTimeout(expiry);
      if (!disposed) setNotice({ kind: 'hidden' });
      release?.();
      port.stop();
    };
    const expiry = window.setTimeout(finish, 120000);
    void port.offer().then(
      (available) => {
        if (disposed || ended) return;
        if (!available) {
          ended = true;
          window.clearTimeout(expiry);
          return;
        }
        setNotice({ kind: 'offer', ready: false, review: () => void begin().catch(finish), stop: finish });
      },
      () => {
        if (!disposed) finish();
      },
    );
    const begin = async () => {
      if (ended || disposed || release) return;
      const source = inspectionState('desktop');
      const workspace = source?.layout.workspaces[source.layout.selected]?.id;
      if (!source || !workspace || document.hidden) return;
      const session = terms.layoutSession(source.machine);
      if (!session) return;
      const read = () => {
        const next = inspectionState('desktop');
        return !ended &&
          !document.hidden &&
          terms.layoutSession(source.machine) === session &&
          next?.identity === source.identity &&
          next.machine === source.machine &&
          next.paired === source.paired &&
          next.layout.workspaces[next.layout.selected]?.id === workspace
          ? next
          : undefined;
      };
      const sampling = new AbortController();
      let inspector = windowInspector(read);
      if (!inspector.request({ op: 'window.list' }).ok) return finish();
      setNotice({ kind: 'checking', stop: finish });
      const offIdentity = useAccess.subscribe(finish);
      const offStore = useStore.subscribe((next, prev) => {
        const machine = next.machines[source.machine];
        const old = prev.machines[source.machine];
        if (
          machine?.status !== 'ready' ||
          machine.kind !== old?.kind ||
          machine.target !== old?.target ||
          next.machineId !== prev.machineId ||
          next.settingsTab?.active ||
          next.connected !== prev.connected
        )
          finish();
      });
      const offTerms = useTerms.subscribe((next, prev) => {
        const layout = next.machines[source.machine]?.layout;
        if (!next.connected || terms.layoutSession(source.machine) !== session || layout?.workspaces[layout.selected]?.id !== workspace)
          finish();
        else if (layout !== prev.machines[source.machine]?.layout) inspector.invalidate();
      });
      const invalidate = () => inspector.invalidate();
      document.addEventListener('visibilitychange', finish);
      window.addEventListener('pagehide', finish);
      let offPlugins: (() => void) | undefined;
      const offPanels = watchInspectionPanels(source.machine, () => inspector.invalidate());
      const offFocus = watchInspectionFocus(invalidate);
      release = () => {
        sampling.abort();
        inspector.revoke();
        offIdentity();
        offStore();
        offPlugins?.();
        offPanels();
        offTerms();
        document.removeEventListener('visibilitychange', finish);
        window.removeEventListener('pagehide', finish);
        offFocus();
      };
      try {
        const grant = await port.allow({ machine: source.machine, workspace });
        if (!grant || ended) return;
        // The native prompt can overlap a
        // same-workspace write. Keep the grant private until it settles.
        const settled = () => terms.whenSynchronized(source.machine, AbortSignal.any([sampling.signal, AbortSignal.timeout(2000)]));
        if (!(await settled()) || !read()) return;
        const withPlugins = inspectionAllowed(grant, 'plugins.list');
        const choice = grant.pluginSwitch;
        if (withPlugins || choice) offPlugins = watchInspectionPlugins(source.machine, invalidate, withPlugins ? undefined : choice?.id);
        let lastActivity: InspectionReply['result'] | undefined;
        let lastTiming: InspectionReply['result'] | undefined;
        let lastLayout: Extract<InspectionReply['result'], { layout: unknown }> | undefined;
        window.clearTimeout(expiry);
        inspector.revoke();
        inspector = windowInspector(read);
        let preparing = false;
        const preview = async () => {
          if (preparing || ended) return;
          preparing = true;
          const ready = await settled();
          preparing = false;
          if (!ready || ended) return finish();
          // A local preview cannot publish a revision to the launcher.
          const local = windowInspector(read);
          const listed = local.request({ op: 'window.list' });
          if (!listed.ok || !('windows' in listed)) return finish();
          const snapshot = local.request({ op: 'layout.read', ...listed.windows[0] });
          local.revoke();
          if (!snapshot.ok) return finish();
          // Opening this dialog takes focus. Keep the last layout prepared
          // for the launcher distinct from the snapshot taken on this click.
          const text = JSON.stringify(
            { snapshot, plugins: withPlugins ? read()?.pluginSnapshot?.() : undefined, lastLayout, lastActivity, lastSample: lastTiming },
            null,
            2,
          );
          setNotice((n) => (n.kind === 'active' && n.stop === finish ? { ...n, snapshot: text } : n));
        };
        setNotice({ kind: 'active', grant, machine: source.machine, stop: finish, preview: () => void preview().catch(finish) });
        let reply: InspectionReply | null = null;
        while (!ended) {
          const job = await port.next(reply);
          if (!job || ended) break;
          // The user can see a new pane before its layout write returns.
          // Only a fresh listing may wait for that revision. Never retarget
          // an operation the launcher issued against an earlier layout.
          if (terms.syncedVersion(source.machine) === undefined) {
            if (job.request.op !== 'window.list') {
              inspector.invalidate();
              reply = { id: job.id, result: { ok: false, error: 'stale_target' } };
              continue;
            }
            if (!(await settled()) || ended) break;
          }
          const result = await inspector.inspect(job.request, grant, sampling.signal, () => port.claimAction(job.id));
          if (ended) break;
          if (result.ok && 'layout' in result) lastLayout = result;
          if (result.ok && 'activity' in result) lastActivity = result;
          if (result.ok && 'timing' in result) lastTiming = result;
          if (!result.ok && result.error !== 'stale_target') break;
          reply = { id: job.id, result };
        }
      } finally {
        finish();
      }
    };
    return () => {
      disposed = true;
      window.clearTimeout(expiry);
      if (release) finish();
    };
  }, [port]);
  if (notice.kind === 'hidden' || (notice.kind === 'offer' && !notice.ready)) return null;
  const closePreview = () => setNotice((n) => (n.kind === 'active' && n.stop === notice.stop ? { ...n, snapshot: undefined } : n));
  return (
    <>
      <NoticeBar
        data-testid="layout-notice"
        tone="warning"
        text={notice.kind === 'active' ? describeSharing(notice) : t(`inspection.${notice.kind}`)}
        onDismiss={notice.kind === 'offer' ? notice.stop : undefined}
        actions={[
          ...(notice.kind === 'active' ? [{ label: t('inspection.preview'), onPress: notice.preview }] : []),
          notice.kind === 'offer'
            ? { primary: true, label: t('inspection.review'), onPress: notice.review }
            : { primary: true, label: t('inspection.stop'), onPress: notice.stop },
        ]}
      />
      {notice.kind === 'active' && notice.snapshot && (
        <Dialog title={t('inspection.snapshot')} onCancel={closePreview}>
          <div className="dialog-body">
            <pre style={{ maxHeight: '50vh', overflow: 'auto' }}>{notice.snapshot}</pre>
          </div>
          <div className="dialog-actions">
            <button type="button" onClick={notice.stop}>
              {t('inspection.stop')}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
