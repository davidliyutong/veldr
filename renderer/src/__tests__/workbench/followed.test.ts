// @vitest-environment jsdom
//
// The machines a browser followed are followed again when the page opens,
// each once it is connected; a machine removed is forgotten.

import { beforeEach, describe, expect, it } from 'vitest';
import { storage } from '@workspace/client-core/brand';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import { FOLLOWED_KEY, rememberFollowed } from '../../state/followed';
import type { MachineState } from '../../lib/machine';
import { FakeHub, settle } from '../fakeTerms';

const machine = (id: string, status: string) => ({ id, label: id, kind: 'ssh', status }) as unknown as MachineState;
const saved = () => JSON.parse(storage.get(FOLLOWED_KEY) ?? '[]') as string[];

describe('followed machines', () => {
  beforeEach(() => {
    storage.remove(FOLLOWED_KEY);
    const hub = new FakeHub();
    hub.machine('a', [], undefined);
    hub.machine('b', [], undefined);
    hub.install();
    useStore.setState(useStore.getInitialState());
  });

  it('discards missing saved ids only after a full snapshot and resists a stale terminal publication', async () => {
    storage.set(FOLLOWED_KEY, JSON.stringify(['a', 'b']));
    const off = rememberFollowed(() => terms);
    try {
      const s = useStore.getState();
      s.upsertMachine(machine('b', 'connecting'));
      expect(saved()).toEqual(['a', 'b']);
      s.setMachines([machine('b', 'connecting')]);
      expect(saved()).toEqual(['b']);
      terms.subscribe('a');
      await settle();
      expect(saved()).toEqual(['b']);
      terms.forget('a');
      s.setMachines([machine('a', 'ready'), machine('b', 'ready')]);
      await settle();
      expect(terms.isSubscribed('a')).toBe(false);
      expect(terms.isSubscribed('b')).toBe(true);
    } finally {
      off();
    }
  });

  it('clears a removed selection in the same publication as the machine list', () => {
    const s = useStore.getState();
    s.setMachines([machine('a', 'ready')]);
    s.setWorkspace('ws');
    const stale: string[] = [];
    const off = useStore.subscribe((x) => {
      if (x.machineId && !x.machines[x.machineId]) stale.push(x.machineId);
    });
    try {
      s.setMachines([]);
      expect(stale).toEqual([]);
      expect(useStore.getState().machineId).toBeUndefined();
      expect(useStore.getState().workspaceId).toBeUndefined();
      s.setMachines([machine('a', 'ready')]);
      s.setMachines([machine('b', 'ready')]);
      expect(useStore.getState().machineId).toBe('b');
      expect(stale).toEqual([]);
    } finally {
      off();
    }
  });

  it('ignores a malformed remembered list without rewriting it on startup', () => {
    storage.set(FOLLOWED_KEY, '{}');
    const off = rememberFollowed(() => terms);
    try {
      expect(storage.get(FOLLOWED_KEY)).toBe('{}');
    } finally {
      off();
    }
  });

  it('follows the machines followed before once they are connected', async () => {
    storage.set(FOLLOWED_KEY, JSON.stringify(['a', 'b']));
    const off = rememberFollowed(() => terms);
    try {
      useStore.getState().setMachines([machine('a', 'connecting'), machine('b', 'ready')]);
      await settle();
      expect(terms.isSubscribed('a')).toBe(false);
      expect(terms.isSubscribed('b')).toBe(true);
      useStore.getState().setMachines([machine('a', 'ready'), machine('b', 'ready')]);
      await settle();
      expect(terms.isSubscribed('a')).toBe(true);
    } finally {
      off();
    }
  });

  it('remembers a machine when it is followed and forgets it when it is removed', async () => {
    const off = rememberFollowed(() => terms);
    try {
      useStore.getState().setMachines([machine('a', 'ready'), machine('b', 'ready')]);
      terms.subscribe('a');
      await settle();
      expect(saved()).toEqual(['a']);
      useStore.getState().setMachines([machine('b', 'ready')]);
      await settle();
      expect(saved()).toEqual([]);
    } finally {
      off();
    }
  });
});
