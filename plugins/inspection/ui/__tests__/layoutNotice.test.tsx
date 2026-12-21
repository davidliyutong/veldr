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
import type { InspectionReply, InspectionJob } from '@workspace/desktop-contract';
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
    const allow = vi.fn(async (_scope: { machine: string; workspace: string }): Promise<boolean> => false);
    const activeRead = outcome === 'list during write' || outcome === 'stop during list';
    let send!: (job: InspectionJob) => void;
    const next = vi.fn(async (reply: InspectionReply | null) => {
      if (!activeRead || reply) return null;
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
          if (name === 'next') return await next(params as InspectionReply | null);
          return undefined;
        },
        send: (name: string) => {
          if (name === 'stop') stop();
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
        return true;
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
        expect(stop).toHaveBeenCalledTimes(1);
      }
      await act(async () => {
        resume();
        await settle();
      });
      expect(await writer).toBe(outcome !== 'refused');
      if (activeRead) {
        expect(next).toHaveBeenCalledWith(null);
        await act(async () => {
          model.mutate('local', (l) => renameWorkspace(l, 'aaaa1111', 'another write'));
          send({ id: 7, request: { op: 'window.list' } });
        });
        expect(next).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        if (outcome === 'stop during list') {
          act(() => applySession({ client: 'remote', user: 'paired-user' }));
          expect(stop).toHaveBeenCalledOnce();
        }
        await act(async () => {
          resume();
          await settle();
        });
        if (outcome === 'list during write') {
          expect(next).toHaveBeenLastCalledWith({
            id: 7,
            result: {
              ok: true,
              windows: [{ window: expect.any(String), revision: 1 }],
            },
          });
        } else expect(next).toHaveBeenCalledTimes(1);
      } else if (outcome === 'committed') expect(next).toHaveBeenCalledWith(null);
      else expect(next).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      div.remove();
      setHostForTest(undefined);
      useStore.setState(initial, true);
      useAccess.setState(identity, true);
    }
  },
);
