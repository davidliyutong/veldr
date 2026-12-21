import { test, expect } from 'bun:test';
import { Fail } from '#shared/lib/fail.ts';
import { taskResources } from '#shared/proto/taskResources.ts';
import type { MachineSession } from './feature.ts';
import { TaskSlots } from './taskSlots.ts';

test('cancelled work reserves capacity through the last close without exposing another session', async () => {
  let now = 100;
  const slots = new TaskSlots(1, () => now);
  const owner = { id: 1 } as MachineSession;
  const other = { id: 1 } as MachineSession;
  const controller = new AbortController();
  const next = { session: other, signal: new AbortController().signal };
  let finish!: () => void;
  let idle!: () => Promise<void>;
  const close = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const work = slots.run({ session: owner, signal: controller.signal }, async (pending) => {
    idle = () => pending.idle();
    await pending.run(() => close, controller.signal);
  });
  expect(slots.snapshot(owner).running).toBe(1);
  now += 5;
  controller.abort();
  now += 8;
  await expect(work).rejects.toBe(controller.signal.reason);
  const draining = slots.snapshot(owner);
  expect(draining).toMatchObject({
    running: 0,
    draining: 1,
    oldestMs: 13,
    cancelled: 1,
    lastCancellation: { workMs: 5, cleanupMs: 8, released: false },
  });
  await expect(slots.run(next, async () => true)).rejects.toMatchObject({ code: 'busy' });
  expect(slots.snapshot(other)).toMatchObject({ running: 0, draining: 0, oldestMs: 0, cancelled: 0, busy: 1 });
  const released = idle();
  finish();
  await released;
  now += 20;
  expect(slots.snapshot(owner).lastCancellation).toEqual({ workMs: 5, cleanupMs: 8, released: true });
  expect(draining.lastCancellation?.released).toBe(false);
  await expect(
    slots.run(next, async () => {
      throw new Fail('timeout', 504);
    }),
  ).rejects.toMatchObject({ code: 'timeout' });
  const { resources } = await slots.run(next, async () => true);
  expect(taskResources.parse(resources)).toEqual({
    capacity: 1,
    running: 0,
    draining: 0,
    oldestMs: 0,
    completed: 1,
    cancelled: 0,
    timedOut: 1,
    failed: 0,
    busy: 1,
  });
  expect(slots.snapshot(owner)).toMatchObject({ draining: 0, oldestMs: 0, busy: 0 });
});

test('late cleanup cannot mark a newer cancellation as released', async () => {
  let now = 0;
  const slots = new TaskSlots(2, () => now);
  const session = { id: 1 } as MachineSession;
  async function cancel(after: number, taskTrace: string) {
    let finish!: () => void;
    const close = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ctl = new AbortController();
    let idle!: () => Promise<void>;
    const job = slots.run({ session, signal: ctl.signal, taskTrace }, async (pending) => {
      pending.track(close);
      idle = () => pending.idle();
      now += after;
      ctl.abort();
    });
    await expect(job).rejects.toMatchObject({ code: 'cancelled' });
    return async () => {
      const drained = idle();
      finish();
      await drained;
    };
  }
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  const first = await cancel(12, a);
  const second = await cancel(4, b);
  now += 3;
  await first();
  const query = (previous: string) =>
    slots.run({ session, signal: new AbortController().signal, taskTrace: 'c'.repeat(32) + ':' + previous }, async () => true);
  expect((await query(a)).resources.lastCancellation?.matched).toBeUndefined();
  const { resources } = await query(b);
  expect(resources.lastCancellation?.matched).toBe(true);
  expect(JSON.stringify(resources)).not.toContain(b);
  expect(taskResources.parse(resources)).toMatchObject({
    cancelled: 2,
    draining: 1,
    lastCancellation: { workMs: 4, cleanupMs: 3, released: false },
  });
  now += 2;
  await second();
  expect((await query(b)).resources.lastCancellation).toMatchObject({ released: true, matched: true });
  expect((await query(b + 'x')).resources.lastCancellation?.matched).toBeUndefined();
  const idle = slots.snapshot(session);
  expect(idle.lastCancellation).toEqual({ workMs: 4, cleanupMs: 5, released: true });
  for (const lastCancellation of [
    { ...idle.lastCancellation, released: false },
    { ...idle.lastCancellation, workMs: -1 },
  ]) {
    const snapshot = taskResources.parse({ ...idle, lastCancellation });
    expect(snapshot.cancelled).toBe(2);
    expect(snapshot.lastCancellation).toBeUndefined();
  }
});
