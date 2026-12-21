import { describe, expect, test } from 'bun:test';
import {
  abortStream,
  beginDrain,
  canFlush,
  canReceive,
  completeDrain,
  createStreamLifecycle,
  isClosed,
  isDraining,
} from '../stream-lifecycle.ts';

describe('stream-lifecycle', () => {
  test('receiving -> draining -> closed(drained) hands back the close payload once', () => {
    const s0 = createStreamLifecycle<{ code: number; why: string }>();
    expect([canReceive(s0), canFlush(s0), isDraining(s0), isClosed(s0)]).toEqual([true, true, false, false]);
    expect(completeDrain(s0).transitioned).toBe(false);

    const d = beginDrain(s0, { code: 1001, why: 'plugin_disabled' });
    expect(d.transitioned).toBe(true);
    expect([canReceive(d.state), canFlush(d.state), isDraining(d.state), isClosed(d.state)]).toEqual([false, true, true, false]);
    expect(beginDrain(d.state, { code: 1000, why: 'second' }).transitioned).toBe(false);

    const done = completeDrain(d.state);
    expect(done.transitioned).toBe(true);
    if (!done.transitioned) throw new Error('expected drain completion');
    expect(done.close).toEqual({ code: 1001, why: 'plugin_disabled' });
    expect(done.state).toEqual({ phase: 'closed', reason: 'drained' });
    expect([canReceive(done.state), canFlush(done.state), isDraining(done.state), isClosed(done.state)]).toEqual([
      false,
      false,
      false,
      true,
    ]);

    // Closed is terminal and keeps its original reason.
    expect(completeDrain(done.state).transitioned).toBe(false);
    expect(beginDrain(done.state, { code: 1001, why: 'late' }).transitioned).toBe(false);
    const lateAbort = abortStream(done.state);
    expect(lateAbort).toEqual({ transitioned: false, state: { phase: 'closed', reason: 'drained' } });
  });

  test('abortStream closes immediately from receiving or draining and stays terminal', () => {
    const fromReceiving = abortStream(createStreamLifecycle());
    expect(fromReceiving).toEqual({ transitioned: true, state: { phase: 'closed', reason: 'aborted' } });
    expect(beginDrain(fromReceiving.state).transitioned).toBe(false);
    expect(completeDrain(fromReceiving.state).transitioned).toBe(false);
    expect(abortStream(fromReceiving.state)).toEqual({ transitioned: false, state: { phase: 'closed', reason: 'aborted' } });

    const draining = beginDrain(createStreamLifecycle());
    expect(draining.transitioned).toBe(true);
    const fromDraining = abortStream(draining.state);
    expect(fromDraining).toEqual({ transitioned: true, state: { phase: 'closed', reason: 'aborted' } });
    expect(completeDrain(fromDraining.state).transitioned).toBe(false);
  });
});
