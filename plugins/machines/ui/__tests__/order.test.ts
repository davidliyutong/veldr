// @vitest-environment jsdom
import { it, expect } from 'vitest';
import { useStore } from '@host/windowState';
import { moveMachineOrder } from '../order';

it('skips rejected intermediate orders and respects a replacement machine list', async () => {
  const snapshot = ['a', 'b', 'c'].map((id) => ({ id, label: id, kind: 'ssh', status: 'ready', enabled: true, updated_at: 0 }) as const);
  useStore.getState().setMachines(snapshot);
  const pending = (id: string) => {
    let reject!: () => void;
    const result = moveMachineOrder(
      [id],
      0,
      () =>
        new Promise<void>((_, fail) => {
          reject = () => fail(new Error('refused'));
        }),
    );
    return async () => {
      reject();
      await expect(result).rejects.toThrow('refused');
    };
  };
  const first = pending('c');
  const second = pending('b');
  await first();
  expect(useStore.getState().order).toEqual(['b', 'c', 'a']);
  await second();
  expect(useStore.getState().order).toEqual(['a', 'b', 'c']);
  const late = pending('b');
  useStore.getState().setMachines(snapshot.slice(1));
  await late();
  expect(useStore.getState().order).toEqual(['b', 'c']);
});
