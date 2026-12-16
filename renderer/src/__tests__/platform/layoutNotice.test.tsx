// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { applySession, useAccess } from '../../platform/access';
import { LayoutNotice } from '../../components/LayoutNotice';
import type { InspectionReply, InspectionJob, InspectionGrant } from '@workspace/desktop-contract';
import { host, setHostForTest } from '../../host';
import { useStore } from '../../state/store';
import type { MachineState } from '../../lib/machine';
import { renameWorkspace } from '../../core/layout';
import { FakeHub, settle } from '../fakeTerms';

it.each(['committed', 'refused', 'identity changed', 'list during write', 'stop during list'])(
  'requires a synchronized layout before and after review (%s)',
  async (outcome) => {
    const hub = new FakeHub();
    hub.machine('local', [], { version: 2, selected: 0, workspaces: [{ id: 'aaaa1111', name: 'before', cwd: '', tabs: [], selected: 0 }] });
    const model = hub.install();
    const initial = useStore.getState();
    const identity = useAccess.getState();
    const stop = vi.fn();
    const allow = vi.fn(async (): Promise<InspectionGrant> => false);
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
      setHostForTest({
        ...host(),
        mode: 'local',
        inspection: { offer: async () => true, allow, stop, next, claimAction: async () => false },
      });
      applySession({ client: 'desktop' });
      useStore.setState({
        connected: true,
        machineId: 'local',
        machines: { local: { id: 'local', kind: 'local', status: 'ready' } as MachineState },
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
        return { layout: true } as const;
      });
      await act(async () => {
        div.querySelector<HTMLButtonElement>('.ui-notice-actions button')!.click();
        await settle();
      });
      expect(allow).toHaveBeenCalledExactlyOnceWith({ machine: 'local', workspace: 'aaaa1111' });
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
          expect(next).toHaveBeenLastCalledWith({ id: 7, result: { ok: true, windows: [{ window: expect.any(String), revision: 1 }] } });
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
