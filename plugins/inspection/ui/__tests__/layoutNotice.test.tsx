// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { applySession, useAccess } from '../../../../renderer/src/platform/access';
import {
  LayoutNotice,
  activateLayoutSharing,
  beginLayoutConfirmation,
  createLayoutSharing,
  offerLayoutSharing,
  setOfferReady,
  setSharingSnapshot,
  stopLayoutSharing,
} from '../LayoutNotice';
import type { InspectionAllowResult, InspectionJob, InspectionNextParams } from '@workspace/desktop-contract';
import { host, setHostForTest } from '../../../../renderer/src/host';
import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import { renameWorkspace } from '@host/layout';
import { FakeHub, settle } from '@test/hub';

it('layout sharing UI state transitions enforce unshared -> confirming -> sharing invariants', () => {
  const review = () => {};
  const stop = () => {};
  const otherStop = () => {};
  const preview = () => {};

  const initial = createLayoutSharing();
  expect(initial).toEqual({ kind: 'unshared', offered: false });
  expect(setOfferReady(initial, true)).toBe(initial);
  expect(beginLayoutConfirmation(initial, stop)).toBe(initial);
  expect(activateLayoutSharing(initial, { preview, stop })).toBe(initial);
  expect(setSharingSnapshot(initial, stop, '{}')).toBe(initial);

  const offered = offerLayoutSharing(initial, { review, stop });
  expect(offered).toEqual({
    kind: 'unshared',
    offered: true,
    ready: false,
    review,
    stop,
  });
  expect(offerLayoutSharing(offered, { review, stop })).toBe(offered);
  expect(setOfferReady(offered, false)).toBe(offered);

  const ready = setOfferReady(offered, true);
  expect(ready).toEqual({
    kind: 'unshared',
    offered: true,
    ready: true,
    review,
    stop,
  });
  expect(activateLayoutSharing(ready, { preview, stop })).toBe(ready);

  const confirming = beginLayoutConfirmation(ready, stop);
  expect(confirming).toEqual({ kind: 'confirming', stop });
  expect(offerLayoutSharing(confirming, { review, stop })).toBe(confirming);
  expect(setOfferReady(confirming, false)).toBe(confirming);
  expect(setSharingSnapshot(confirming, stop, '{}')).toBe(confirming);

  const sharing = activateLayoutSharing(confirming, { preview, stop });
  expect(sharing).toEqual({ kind: 'sharing', preview, stop });
  expect(beginLayoutConfirmation(sharing, stop)).toBe(sharing);

  expect(setSharingSnapshot(sharing, otherStop, '{}')).toBe(sharing);
  const withSnap = setSharingSnapshot(sharing, stop, '{"ok":true}');
  expect(withSnap).toEqual({
    kind: 'sharing',
    preview,
    stop,
    snapshot: '{"ok":true}',
  });
  expect(setSharingSnapshot(withSnap, stop, undefined)).toEqual({
    kind: 'sharing',
    preview,
    stop,
    snapshot: undefined,
  });

  expect(stopLayoutSharing()).toEqual({ kind: 'unshared', offered: false });
});

it.each(['committed', 'refused', 'identity changed', 'list during write', 'stop during list'])(
  'requires a synchronized layout before and after review (%s)',
  async (outcome) => {
    const hub = new FakeHub();
    hub.machine('local', [], {
      version: 2,
      selected: 0,
      workspaces: [{ id: 'aaaa1111', name: 'before', cwd: '', tabs: [], selected: 0 }],
    });
    const model = hub.install();
    const initial = useStore.getState();
    const identity = useAccess.getState();
    const stop = vi.fn();
    const revoke = vi.fn();
    const allow = vi.fn(async (_scope: { machine: string; workspace: string }): Promise<InspectionAllowResult> => ({ ok: false }));
    const activeRead = outcome === 'list during write' || outcome === 'stop during list';
    let send!: (job: InspectionJob) => void;
    const next = vi.fn(async (params: InspectionNextParams) => {
      if (!activeRead || params.reply) return null;
      return new Promise<InspectionJob>((resolve) => {
        send = resolve;
      });
    });
    const div = document.createElement('div');
    document.body.append(div);
    const root = createRoot(div);
    try {
      const bridge = {
        call: async (name: string, params?: unknown) => {
          if (name === 'offer') return true;
          if (name === 'allow') return await allow(params as { machine: string; workspace: string });
          if (name === 'next') return await next(params as InspectionNextParams);
          return undefined;
        },
        send: (name: string, params?: unknown) => {
          if (name === 'stop') stop();
          if (name === 'revoke') revoke(params);
        },
      };
      setHostForTest({
        ...host(),
        mode: 'local',
        plugin: (id) => (id === 'inspection' ? bridge : undefined),
      });
      applySession({ client: 'desktop' });
      useStore.setState({
        connected: true,
        machineId: 'local',
        machines: {
          local: {
            id: 'local',
            kind: 'local',
            status: 'ready',
          } as MachineState,
        },
      });
      await act(async () => root.render(<LayoutNotice />));
      const offered = () => !!div.querySelector('[data-testid="layout-notice"]');
      expect(offered()).toBe(false);
      await act(async () => {
        model.subscribe('local');
        await settle();
      });
      expect(offered()).toBe(true);
      act(() => {
        applySession({ client: 'remote', user: 'paired-user' });
      });
      expect(offered()).toBe(false);
      act(() => {
        applySession({ client: 'desktop' });
      });
      expect(offered()).toBe(true);
      hub.refuse.add('doc.set');
      await act(async () => {
        model.mutate('local', (l) => renameWorkspace(l, 'aaaa1111', 'refused'));
        await settle();
      });
      expect(model.syncedVersion('local')).toBeUndefined();
      expect(offered()).toBe(false);
      hub.refuse.clear();
      let resume!: () => void;
      const handle = hub.handle.bind(hub);
      hub.handle = (msg) => {
        if (msg.method === 'doc.set') resume = () => handle(msg);
        else handle(msg);
      };
      act(() => {
        model.mutate('local', (l) => renameWorkspace(l, 'aaaa1111', 'accepted'));
      });
      expect(offered()).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      await act(async () => {
        resume();
        await settle();
      });
      expect(offered()).toBe(true);
      expect(allow).not.toHaveBeenCalled();

      // A same-workspace layout write can begin during the native prompt.
      allow.mockImplementationOnce(async () => {
        model.mutate('local', (l) => renameWorkspace(l, 'aaaa1111', 'while checking'));
        return { ok: true, grant: 1 };
      });
      await act(async () => {
        div.querySelector<HTMLButtonElement>('.ui-notice-actions button')!.click();
        await settle();
      });
      expect(allow).toHaveBeenCalledExactlyOnceWith({
        machine: 'local',
        workspace: 'aaaa1111',
      });
      expect(next).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      const writer = model.whenWritten('local');
      if (outcome === 'refused') hub.refuse.add('doc.set');
      if (outcome === 'identity changed') {
        act(() => applySession({ client: 'remote', user: 'paired-user' }));
        expect(revoke).toHaveBeenCalledExactlyOnceWith(1);
        expect(stop).not.toHaveBeenCalled();
      }
      await act(async () => {
        resume();
        await settle();
      });
      expect(await writer).toBe(outcome !== 'refused');
      if (activeRead) {
        expect(next).toHaveBeenCalledWith({ grant: 1, reply: null });
        await act(async () => {
          model.mutate('local', (l) => renameWorkspace(l, 'aaaa1111', 'another write'));
          send({ id: 7, request: { op: 'window.list' } });
        });
        expect(next).toHaveBeenCalledTimes(1);
        expect(revoke).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        if (outcome === 'stop during list') {
          act(() => applySession({ client: 'remote', user: 'paired-user' }));
          expect(revoke).toHaveBeenCalledExactlyOnceWith(1);
        }
        await act(async () => {
          resume();
          await settle();
        });
        if (outcome === 'list during write') {
          expect(next).toHaveBeenLastCalledWith({
            grant: 1,
            reply: {
              id: 7,
              result: {
                ok: true,
                windows: [{ window: expect.any(String), revision: 1 }],
              },
            },
          });
        } else expect(next).toHaveBeenCalledTimes(1);
      } else if (outcome === 'committed') expect(next).toHaveBeenCalledWith({ grant: 1, reply: null });
      else expect(next).not.toHaveBeenCalled();
      expect(revoke).toHaveBeenCalledExactlyOnceWith(1);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      div.remove();
      setHostForTest(undefined);
      useStore.setState(initial, true);
      useAccess.setState(identity, true);
    }
  },
);

it('recovers to offered state after visibilitychange, settings switch, or null next() and allows Grant #2 re-authorization; explicit stop ends permanently', async () => {
  const hub = new FakeHub();
  hub.machine('local', [], {
    version: 2,
    selected: 0,
    workspaces: [{ id: 'aaaa1111', name: 'ws1', cwd: '', tabs: [], selected: 0 }],
  });
  const model = hub.install();
  const initial = useStore.getState();
  const identity = useAccess.getState();
  let offerOpen = true;
  let grantSeq = 0;
  const revokes: Array<number | undefined> = [];
  const stops = vi.fn();
  const nextCalls: InspectionNextParams[] = [];
  let resolveNext: ((job: InspectionJob | null) => void) | undefined;

  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  const primaryButton = () => div.querySelector<HTMLButtonElement>('.ui-notice-actions button.primary');
  const noticeEl = () => div.querySelector('[data-testid="layout-notice"]');

  try {
    const bridge = {
      call: async (name: string, params?: unknown) => {
        if (name === 'offer') return offerOpen;
        if (name === 'allow') return { ok: true as const, grant: ++grantSeq };
        if (name === 'next') {
          nextCalls.push(params as InspectionNextParams);
          return new Promise<InspectionJob | null>((resolve) => {
            resolveNext = resolve;
          });
        }
        return undefined;
      },
      send: (name: string, params?: unknown) => {
        if (name === 'revoke') revokes.push(params as number | undefined);
        if (name === 'stop') {
          offerOpen = false;
          stops();
        }
      },
    };
    setHostForTest({
      ...host(),
      mode: 'local',
      plugin: (id) => (id === 'inspection' ? bridge : undefined),
    });
    applySession({ client: 'desktop' });
    useStore.setState({
      connected: true,
      machineId: 'local',
      machines: {
        local: { id: 'local', kind: 'local', status: 'ready' } as MachineState,
      },
    });
    await act(async () => {
      root.render(<LayoutNotice />);
      model.subscribe('local');
      await settle();
    });
    expect(noticeEl()).toBeTruthy();

    // Grant #1 starts sharing.
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls).toEqual([{ grant: 1, reply: null }]);
    expect(stops).not.toHaveBeenCalled();

    // 1. Window hide (visibilitychange) revokes Grant #1 and returns to offered state (no permanent stop).
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
    });
    expect(revokes).toEqual([1]);
    expect(stops).not.toHaveBeenCalled();
    expect(noticeEl()).toBeTruthy();

    // 2. Re-authorize Grant #2 -> settings tab switch revokes Grant #2, hides while in settings, re-offers on exit.
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls.at(-1)).toEqual({ grant: 2, reply: null });
    await act(async () => {
      useStore.setState({
        settingsTab: { active: true, view: { page: 'general' } },
      });
      await settle();
    });
    expect(revokes).toEqual([1, 2]);
    expect(noticeEl()).toBeNull();
    await act(async () => {
      useStore.setState({
        settingsTab: { active: false, view: { page: 'general' } },
      });
      await settle();
    });
    expect(noticeEl()).toBeTruthy();

    // 3. Re-authorize Grant #3 -> Main revokes (next() returns null) -> returns to offered state.
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls.at(-1)).toEqual({ grant: 3, reply: null });
    await act(async () => {
      resolveNext?.(null);
      await settle();
    });
    expect(revokes).toEqual([1, 2, 3]);
    expect(stops).not.toHaveBeenCalled();
    expect(noticeEl()).toBeTruthy();

    // 4. Re-authorize Grant #4 -> explicit Stop button click permanently stops and never re-offers.
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls.at(-1)).toEqual({ grant: 4, reply: null });
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(stops).toHaveBeenCalledOnce();
    expect(revokes).toEqual([1, 2, 3]);
    expect(noticeEl()).toBeNull();
  } finally {
    act(() => root.unmount());
    div.remove();
    setHostForTest(undefined);
    useStore.setState(initial, true);
    useAccess.setState(identity, true);
  }
});

it('revoking locally while allow() is pending sends targeted revoke(grant) if allow() resolves late', async () => {
  const hub = new FakeHub();
  hub.machine('local', [], {
    version: 2,
    selected: 0,
    workspaces: [{ id: 'aaaa1111', name: 'ws1', cwd: '', tabs: [], selected: 0 }],
  });
  const model = hub.install();
  const initial = useStore.getState();
  const identity = useAccess.getState();
  const revokes: Array<number | undefined> = [];
  const stops = vi.fn();
  let resolveAllow1!: (r: InspectionAllowResult) => void;
  const allow1 = new Promise<InspectionAllowResult>((r) => {
    resolveAllow1 = r;
  });
  let allowCalls = 0;

  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);

  try {
    const bridge = {
      call: async (name: string) => {
        if (name === 'offer') return true;
        if (name === 'allow') {
          allowCalls++;
          return allowCalls === 1 ? await allow1 : { ok: true as const, grant: 2 };
        }
        if (name === 'next') return new Promise<InspectionJob | null>(() => {});
        return undefined;
      },
      send: (name: string, params?: unknown) => {
        if (name === 'revoke') revokes.push(params as number | undefined);
        if (name === 'stop') stops();
      },
    };
    setHostForTest({
      ...host(),
      mode: 'local',
      plugin: (id) => (id === 'inspection' ? bridge : undefined),
    });
    applySession({ client: 'desktop' });
    useStore.setState({
      connected: true,
      machineId: 'local',
      machines: {
        local: { id: 'local', kind: 'local', status: 'ready' } as MachineState,
      },
    });
    await act(async () => {
      root.render(<LayoutNotice />);
      model.subscribe('local');
      await settle();
    });

    // Click Review -> allow #1 is pending.
    await act(async () => {
      div.querySelector<HTMLButtonElement>('.ui-notice-actions button.primary')!.click();
      await settle();
    });
    // Window hides before allow #1 resolves -> local revoke + re-offer.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
    });
    expect(revokes).toEqual([undefined]);

    // Start Grant #2, then let late allow #1 resolve { ok: true, grant: 1 }.
    await act(async () => {
      div.querySelector<HTMLButtonElement>('.ui-notice-actions button.primary')!.click();
      await settle();
    });
    await act(async () => {
      resolveAllow1({ ok: true, grant: 1 });
      await settle();
    });
    // Late allow #1 must send token-scoped revoke(1), never un-scoped revoke(undefined) or stop().
    expect(revokes).toEqual([undefined, 1]);
    expect(stops).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    div.remove();
    setHostForTest(undefined);
    useStore.setState(initial, true);
    useAccess.setState(identity, true);
  }
});

it('recovers to offered state and rebinds offer after transient remote hub disconnect and reconnect', async () => {
  const hub = new FakeHub();
  hub.machine('local', [], {
    version: 2,
    selected: 0,
    workspaces: [{ id: 'aaaa1111', name: 'ws1', cwd: '', tabs: [], selected: 0 }],
  });
  const model = hub.install();
  const initial = useStore.getState();
  const identity = useAccess.getState();
  let remoteOnline = true;
  let offerCalls = 0;
  let grantSeq = 0;
  const revokes: Array<number | undefined> = [];
  const stops = vi.fn();
  const nextCalls: InspectionNextParams[] = [];
  let resolveNext: ((job: InspectionJob | null) => void) | undefined;

  const div = document.createElement('div');
  document.body.append(div);
  const root = createRoot(div);
  const primaryButton = () => div.querySelector<HTMLButtonElement>('.ui-notice-actions button.primary');
  const noticeEl = () => div.querySelector('[data-testid="layout-notice"]');

  try {
    const bridge = {
      call: async (name: string, params?: unknown) => {
        if (name === 'offer') {
          offerCalls++;
          return remoteOnline;
        }
        if (name === 'allow') return { ok: true as const, grant: ++grantSeq };
        if (name === 'next') {
          nextCalls.push(params as InspectionNextParams);
          return new Promise<InspectionJob | null>((resolve) => {
            resolveNext = resolve;
          });
        }
        return undefined;
      },
      send: (name: string, params?: unknown) => {
        if (name === 'revoke') revokes.push(params as number | undefined);
        if (name === 'stop') stops();
      },
    };
    setHostForTest({
      ...host(),
      mode: 'remote',
      plugin: (id) => (id === 'inspection' ? bridge : undefined),
    });
    applySession({ client: 'remote', user: 'paired-user' });
    useStore.setState({
      connected: true,
      machineId: 'local',
      machines: {
        local: { id: 'local', kind: 'local', status: 'ready' } as MachineState,
      },
    });
    await act(async () => {
      root.render(<LayoutNotice />);
      model.subscribe('local');
      await settle();
    });
    expect(noticeEl()).toBeTruthy();
    const initialOffers = offerCalls;

    // 1. Offered (not yet sharing) -> disconnect -> reconnect refreshes offer() on Main to rebind new session.
    remoteOnline = false;
    await act(async () => {
      useStore.setState({ connected: false });
      await settle();
    });
    expect(noticeEl()).toBeNull();
    remoteOnline = true;
    await act(async () => {
      useStore.setState({ connected: true });
      await settle();
    });
    expect(offerCalls).toBe(initialOffers + 1);
    expect(noticeEl()).toBeTruthy();

    // 2. Grant #1 active -> Main revokes on remote drop (next() returns null BEFORE useStore.connected flips false,
    //    so offer() returns false immediately while connected is still briefly true!).
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls).toEqual([{ grant: 1, reply: null }]);
    remoteOnline = false;
    await act(async () => {
      resolveNext?.(null);
      await settle();
    });
    expect(revokes).toEqual([1]);
    expect(stops).not.toHaveBeenCalled();
    expect(noticeEl()).toBeNull();

    // Store catches up with disconnect, then remote hub reconnects -> offer() succeeds again and Grant #2 works!
    await act(async () => {
      useStore.setState({ connected: false });
      await settle();
    });
    remoteOnline = true;
    await act(async () => {
      useStore.setState({ connected: true });
      await settle();
    });
    expect(noticeEl()).toBeTruthy();
    await act(async () => {
      primaryButton()!.click();
      await settle();
    });
    expect(nextCalls.at(-1)).toEqual({ grant: 2, reply: null });
    expect(stops).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    div.remove();
    setHostForTest(undefined);
    useStore.setState(initial, true);
    useAccess.setState(identity, true);
  }
});
