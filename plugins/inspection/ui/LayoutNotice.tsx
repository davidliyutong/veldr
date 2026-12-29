import { useWindow } from '@workspace/ui/window';
// @state layout-sharing | Current desktop window, machine and workspace | identity, connection, visibility or workspace change | revoke active grant and re-offer for new native confirmation while channel stays open | retire active grant and discard pending replies | Desktop main document and authenticated session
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
  const isOfferReady = () => {
    const source = inspectionState('desktop');
    return !!source && canInspect(source);
  };
  useLayoutEffect(() => {
    if (!offered) return;
    // The focused tab can already be visible while its layout is in flight.
    // Offer review only once the current workspace has a settled revision.
    const update = () => setNotice((n) => setOfferReady(n, isOfferReady()));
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
    let stopped = false;
    let everOffered = false;
    let offerSeq = 0;
    type ActiveAttempt = {
      revoked: boolean;
      grant?: number;
      cleanup: () => void;
    };
    let active: ActiveAttempt | undefined;

    const stopPermanent = () => {
      if (stopped) return;
      stopped = true;
      offerSeq++;
      const current = active;
      active = undefined;
      if (current && !current.revoked) {
        current.revoked = true;
        current.cleanup();
      }
      if (!disposed) setNotice(stopLayoutSharing());
      port.send('stop');
    };

    const reoffer = () => {
      if (disposed || stopped || active) return;
      const seq = ++offerSeq;
      setNotice(stopLayoutSharing());
      void port.call('offer').then(
        (available) => {
          if (disposed || stopped || active || seq !== offerSeq) return;
          if (!available) {
            if (!everOffered && useStore.getState().connected) stopped = true;
            setNotice(stopLayoutSharing());
            return;
          }
          everOffered = true;
          setNotice((n) =>
            setOfferReady(
              offerLayoutSharing(n, {
                review: () => void begin().catch(() => {}),
                stop: stopPermanent,
              }),
              isOfferReady(),
            ),
          );
        },
        () => {
          if (!disposed && !stopped && !active && seq === offerSeq) stopPermanent();
        },
      );
    };

    // Re-check offer on hub reconnect so a transient paired-hub disconnect
    // (where offer() temporarily returns false or an offered binding pins the
    // prior session) recovers cleanly once the new session is connected.
    const offReconnect = useStore.subscribe((next, prev) => {
      if (!prev.connected && next.connected && !stopped && !active) reoffer();
    });

    reoffer();

    const begin = async () => {
      if (stopped || disposed || active) return;
      const source = inspectionState('desktop');
      const workspace = source?.layout.workspaces[source.layout.selected]?.id;
      if (!source || !workspace || document.hidden) return;
      const session = terms.layoutSession(source.machine);
      if (!session) return;

      const sampling = new AbortController();
      const attempt: ActiveAttempt = {
        revoked: false,
        cleanup: () => {},
      };
      const isCurrent = () => !attempt.revoked && !stopped && !disposed && active === attempt;
      const read = () => {
        const next = inspectionState('desktop');
        return isCurrent() &&
          !document.hidden &&
          terms.layoutSession(source.machine) === session &&
          next?.identity === source.identity &&
          next.machine === source.machine &&
          next.paired === source.paired &&
          next.layout.workspaces[next.layout.selected]?.id === workspace
          ? next
          : undefined;
      };
      active = attempt;
      let inspector = windowInspector(read);
      if (!inspector.request({ op: 'window.list' }).ok) {
        active = undefined;
        inspector.revoke();
        reoffer();
        return;
      }

      const stopAttempt = () => stopPermanent();
      const revokeAttempt = (notifyMain = true) => {
        if (attempt.revoked) return;
        attempt.revoked = true;
        if (active === attempt) active = undefined;
        attempt.cleanup();
        if (notifyMain && !stopped) port.send('revoke', attempt.grant);
        if (!disposed && !stopped) reoffer();
      };
      const onRevoke = () => revokeAttempt(true);

      setNotice((n) => beginLayoutConfirmation(n, stopAttempt));
      const offIdentity = useAccess.subscribe(onRevoke);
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
          onRevoke();
      });
      const offTerms = useTerms.subscribe((next, prev) => {
        const layout = next.machines[source.machine]?.layout;
        if (!next.connected || terms.layoutSession(source.machine) !== session || layout?.workspaces[layout.selected]?.id !== workspace)
          onRevoke();
        else if (layout !== prev.machines[source.machine]?.layout) inspector.invalidate();
      });
      const invalidate = () => inspector.invalidate();
      document.addEventListener('visibilitychange', onRevoke);
      window.addEventListener('pagehide', onRevoke);
      let offPlugins: (() => void) | undefined;
      const offPanels = watchInspectionPanels(source.machine, () => inspector.invalidate());
      const offFocus = watchInspectionFocus(invalidate);
      attempt.cleanup = () => {
        sampling.abort();
        inspector.revoke();
        offIdentity();
        offStore();
        offPlugins?.();
        offPanels();
        offTerms();
        document.removeEventListener('visibilitychange', onRevoke);
        window.removeEventListener('pagehide', onRevoke);
        offFocus();
      };

      try {
        const allowed = await port.call('allow', {
          machine: source.machine,
          workspace,
        });
        if (!allowed.ok) return;
        if (!isCurrent()) {
          // If revoked locally before allow returned, revoke specifically this grant token.
          if (!stopped) port.send('revoke', allowed.grant);
          return;
        }
        attempt.grant = allowed.grant;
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
          if (preparing || !isCurrent()) return;
          preparing = true;
          const ready = await settled();
          preparing = false;
          if (!ready || !isCurrent()) return revokeAttempt(true);
          // A local preview cannot publish a revision to the launcher.
          const local = windowInspector(read);
          const listed = local.request({ op: 'window.list' });
          if (!listed.ok || !('windows' in listed)) return revokeAttempt(true);
          const snapshot = local.request({
            op: 'layout.read',
            ...listed.windows[0],
          });
          local.revoke();
          if (!snapshot.ok || !isCurrent()) return revokeAttempt(true);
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
          if (isCurrent()) setNotice((n) => setSharingSnapshot(n, stopAttempt, text));
        };
        setNotice((n) =>
          activateLayoutSharing(n, {
            stop: stopAttempt,
            preview: () => void preview().catch(onRevoke),
          }),
        );
        let reply: InspectionReply | null = null;
        while (isCurrent()) {
          const job: InspectionJob | null = await port.call('next', {
            grant: allowed.grant,
            reply,
          });
          if (!job || !isCurrent()) break;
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
            if (!(await settled()) || !isCurrent()) break;
          }
          const result = await inspector.inspect(job.request, sampling.signal);
          if (!isCurrent()) break;
          if (result.ok && 'layout' in result) lastLayout = result;
          if (result.ok && 'activity' in result) lastActivity = result;
          if (result.ok && 'timing' in result) lastTiming = result;
          if (!result.ok && result.error !== 'stale_target') break;
          reply = { id: job.id, result };
        }
      } finally {
        revokeAttempt(attempt.grant !== undefined);
      }
    };
    return () => {
      disposed = true;
      offerSeq++;
      offReconnect();
      const current = active;
      active = undefined;
      if (current && !current.revoked) {
        current.revoked = true;
        current.cleanup();
        if (!stopped) port.send('revoke', current.grant);
      }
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
