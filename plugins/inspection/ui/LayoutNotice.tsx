import { useWindow } from '@workspace/ui/window';
// @state layout-sharing | Current desktop window, machine and workspace | identity, connection, visibility or workspace change | require a new launch and native confirmation | retire sharing and discard pending replies | Desktop main document and authenticated session
// @state-input window-access | An identity change ends the active delegation
// @state-input terminal-layout | Workspace changes end sharing and in-workspace edits invalidate the target
import { useLayoutEffect, useState } from 'react';
import { useAccess } from '@host/access';
import { desktopPlugin } from '@host/desktop';
import type { InspectionJob, InspectionReply } from '@workspace/desktop-contract';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import { Dialog } from '@workspace/ui/Dialog';
import { NoticeBar } from '@workspace/ui/NoticeBar';
import { desktopEndpoints } from '../desktop/contract';
import { canInspect, windowInspector } from './inspection';
import { inspectionState, watchInspectionFocus, watchInspectionPanels, watchInspectionPlugins } from './inspectionState';

export type LayoutSharingState =
  | { readonly kind: 'unshared'; readonly offered: false }
  | {
      readonly kind: 'unshared';
      readonly offered: true;
      readonly ready: boolean;
      readonly review: () => void;
      readonly stop: () => void;
    }
  | { readonly kind: 'confirming'; readonly stop: () => void }
  | {
      readonly kind: 'sharing';
      readonly preview: () => void;
      readonly stop: () => void;
      readonly snapshot?: string;
    };

// Centralized UI sharing state transitions: illegal combinations (preview or
// snapshot before sharing, review while confirming/sharing) cannot be constructed.
export function createLayoutSharing(): LayoutSharingState {
  return { kind: 'unshared', offered: false };
}

export function offerLayoutSharing(state: LayoutSharingState, actions: { review: () => void; stop: () => void }): LayoutSharingState {
  if (state.kind !== 'unshared' || state.offered) return state;
  return { kind: 'unshared', offered: true, ready: false, ...actions };
}

export function setOfferReady(state: LayoutSharingState, ready: boolean): LayoutSharingState {
  if (state.kind !== 'unshared' || !state.offered || state.ready === ready) return state;
  return { ...state, ready };
}

export function beginLayoutConfirmation(state: LayoutSharingState, stop: () => void): LayoutSharingState {
  if (state.kind !== 'unshared' || !state.offered) return state;
  return { kind: 'confirming', stop };
}

export function activateLayoutSharing(state: LayoutSharingState, actions: { preview: () => void; stop: () => void }): LayoutSharingState {
  if (state.kind !== 'confirming') return state;
  return { kind: 'sharing', ...actions };
}

export function setSharingSnapshot(state: LayoutSharingState, stop: () => void, snapshot: string | undefined): LayoutSharingState {
  if (state.kind !== 'sharing' || state.stop !== stop) return state;
  return { ...state, snapshot };
}

export function stopLayoutSharing(): LayoutSharingState {
  return { kind: 'unshared', offered: false };
}

export function LayoutNotice() {
  const window = useWindow();
  const document = window?.document;

  const port = desktopPlugin('inspection', desktopEndpoints);
  const [notice, setNotice] = useState<LayoutSharingState>(createLayoutSharing);
  const offered = notice.kind === 'unshared' && notice.offered;
  useLayoutEffect(() => {
    if (!offered) return;
    // The focused tab can already be visible while its layout is in flight.
    // Offer review only once the current workspace has a settled revision.
    const update = () => {
      const source = inspectionState('desktop');
      const ready = !!source && canInspect(source);
      setNotice((n) => setOfferReady(n, ready));
    };
    const off = [useStore.subscribe(update), useAccess.subscribe(update), useTerms.subscribe(update), terms.onLayoutSettled(update)];
    update();
    return () => {
      for (const dispose of off) dispose();
    };
  }, [offered]);
  useLayoutEffect(() => {
    setNotice(createLayoutSharing());
    if (!port) return;
    let disposed = false;
    let ended = false;
    let release: (() => void) | undefined;
    const finish = () => {
      if (ended) return;
      ended = true;
      if (!disposed) setNotice(stopLayoutSharing());
      release?.();
      port.send('stop');
    };
    void port.call('offer').then(
      (available) => {
        if (disposed || ended) return;
        if (!available) {
          ended = true;
          return;
        }
        setNotice((n) =>
          offerLayoutSharing(n, {
            review: () => void begin().catch(finish),
            stop: finish,
          }),
        );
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
      setNotice((n) => beginLayoutConfirmation(n, finish));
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
        const allowed = await port.call('allow', {
          machine: source.machine,
          workspace,
        });
        if (!allowed || ended) return;
        // The native prompt can overlap a
        // same-workspace write. Keep sharing private until it settles.
        const settled = () => terms.whenSynchronized(source.machine, AbortSignal.any([sampling.signal, AbortSignal.timeout(2000)]));
        if (!(await settled()) || !read()) return;
        offPlugins = watchInspectionPlugins(source.machine, invalidate);
        let lastActivity: InspectionReply['result'] | undefined;
        let lastTiming: InspectionReply['result'] | undefined;
        let lastLayout: Extract<InspectionReply['result'], { layout: unknown }> | undefined;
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
          const snapshot = local.request({
            op: 'layout.read',
            ...listed.windows[0],
          });
          local.revoke();
          if (!snapshot.ok) return finish();
          // Opening this dialog takes focus. Keep the last layout prepared
          // for the launcher distinct from the snapshot taken on this click.
          const text = JSON.stringify(
            {
              snapshot,
              plugins: read()?.pluginSnapshot?.(),
              lastLayout,
              lastActivity,
              lastSample: lastTiming,
            },
            null,
            2,
          );
          setNotice((n) => setSharingSnapshot(n, finish, text));
        };
        setNotice((n) =>
          activateLayoutSharing(n, {
            stop: finish,
            preview: () => void preview().catch(finish),
          }),
        );
        let reply: InspectionReply | null = null;
        while (!ended) {
          const job: InspectionJob | null = await port.call('next', reply);
          if (!job || ended) break;
          // The user can see a new pane before its layout write returns.
          // Only a fresh listing may wait for that revision. Never retarget
          // an operation the launcher issued against an earlier layout.
          if (terms.syncedVersion(source.machine) === undefined) {
            if (job.request.op !== 'window.list') {
              inspector.invalidate();
              reply = {
                id: job.id,
                result: { ok: false, error: 'stale_target' },
              };
              continue;
            }
            if (!(await settled()) || ended) break;
          }
          const result = await inspector.inspect(job.request, sampling.signal);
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
      if (release) finish();
    };
  }, [port]);
  if (notice.kind === 'unshared' && (!notice.offered || !notice.ready)) return null;
  const closePreview = () => setNotice((n) => setSharingSnapshot(n, notice.stop, undefined));
  const text =
    notice.kind === 'sharing' ? t('inspection.active') : notice.kind === 'confirming' ? t('inspection.checking') : t('inspection.offer');
  return (
    <>
      <NoticeBar
        data-testid="layout-notice"
        tone="warning"
        text={text}
        onDismiss={notice.kind === 'unshared' ? notice.stop : undefined}
        actions={[
          ...(notice.kind === 'sharing' ? [{ label: t('inspection.preview'), onPress: notice.preview }] : []),
          notice.kind === 'unshared'
            ? {
                primary: true,
                label: t('inspection.review'),
                onPress: notice.review,
              }
            : {
                primary: true,
                label: t('inspection.stop'),
                onPress: notice.stop,
              },
        ]}
      />
      {notice.kind === 'sharing' && notice.snapshot && (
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
