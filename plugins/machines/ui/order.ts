import { useStore } from '@host/windowState';
import { movedBlock } from '@host/layout';

export async function moveMachineOrder(
  ids: readonly string[],
  slot: number,
  save: (order: readonly string[], before: readonly string[]) => Promise<void>,
) {
  const before = useStore.getState().order;
  const order = movedBlock(
    before,
    ids.map((id) => before.indexOf(id)),
    slot,
  );
  if (order.every((id, i) => id === before[i])) return;
  const rollback = useStore.getState().stageMachineOrder(order);
  try {
    await save(order, before);
  } catch (error) {
    rollback();
    throw error;
  }
}
