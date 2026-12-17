import { describe, expect, test } from 'bun:test';
import {
  DuplexEndTracker,
  cancelDuplex,
  createDuplexEndState,
  endDuplexLocal,
  endDuplexRemote,
  isDuplexFinished,
  isDuplexLocalEnded,
  isDuplexRemoteEnded,
  type DuplexEndOutcome,
} from './duplex';
import { CancelCode } from './frame';

describe('DuplexEndState transitions and DuplexEndTracker', () => {
  test('supports local-first and remote-first half-close completing cleanly without cancel', () => {
    for (const order of ['local-first', 'remote-first'] as const) {
      const events: string[] = [];
      const outcomes: DuplexEndOutcome[] = [];
      const tracker = new DuplexEndTracker((o) => outcomes.push(o));

      expect(tracker.state).toEqual({ phase: 'open' });
      expect(tracker.finished).toBe(false);
      expect(tracker.localEnded).toBe(false);
      expect(tracker.remoteEnded).toBe(false);

      if (order === 'local-first') {
        expect(tracker.endLocal(() => events.push('local-half-close'))).toBe(true);
        // Repeated local EOF is a no-op.
        expect(tracker.endLocal(() => events.push('dup-local'))).toBe(false);
        expect(tracker.state).toEqual({ phase: 'local_ended' });
        expect(tracker.localEnded).toBe(true);
        expect(tracker.remoteEnded).toBe(false);
        expect(tracker.finished).toBe(false);
        expect(outcomes).toEqual([]);

        expect(tracker.endRemote(() => events.push('remote-half-close'))).toBe(true);
        expect(events).toEqual(['local-half-close', 'remote-half-close']);
      } else {
        expect(tracker.endRemote(() => events.push('remote-half-close'))).toBe(true);
        expect(tracker.endRemote(() => events.push('dup-remote'))).toBe(false);
        expect(tracker.state).toEqual({ phase: 'remote_ended' });
        expect(tracker.localEnded).toBe(false);
        expect(tracker.remoteEnded).toBe(true);
        expect(tracker.finished).toBe(false);
        expect(outcomes).toEqual([]);

        expect(tracker.endLocal(() => events.push('local-half-close'))).toBe(true);
        expect(events).toEqual(['remote-half-close', 'local-half-close']);
      }

      expect(tracker.state).toEqual({ phase: 'closed' });
      expect(tracker.finished).toBe(true);
      expect(tracker.localEnded).toBe(true);
      expect(tracker.remoteEnded).toBe(true);
      expect(outcomes).toEqual([{ kind: 'closed' }]);

      // Post-close EOFs and cancellations are ignored (never double-finish or cancel).
      expect(tracker.endLocal(() => events.push('late-local'))).toBe(false);
      expect(tracker.endRemote(() => events.push('late-remote'))).toBe(false);
      expect(tracker.cancel({ cancelStream: true, code: CancelCode.CANCELLED, reason: 'late' })).toBe(false);
      expect(outcomes).toHaveLength(1);
    }
  });

  test('cancels once from open or half-closed states and ignores subsequent EOFs or cancels', () => {
    for (const start of ['open', 'local_ended', 'remote_ended'] as const) {
      const outcomes: DuplexEndOutcome[] = [];
      const tracker = new DuplexEndTracker((o) => outcomes.push(o));
      if (start === 'local_ended') tracker.endLocal();
      if (start === 'remote_ended') tracker.endRemote();

      expect(tracker.cancel({ cancelStream: true, code: CancelCode.REFUSED, reason: 'plugin_disabled' })).toBe(true);
      expect(tracker.finished).toBe(true);
      expect(outcomes).toEqual([{ kind: 'cancelled', cancelStream: true, code: CancelCode.REFUSED, reason: 'plugin_disabled' }]);

      expect(tracker.cancel({ cancelStream: false, reason: 'second' })).toBe(false);
      expect(tracker.endLocal()).toBe(false);
      expect(tracker.endRemote()).toBe(false);
      expect(outcomes).toHaveLength(1);
    }
  });

  test('re-entrant cancel inside half-close hook transitions cleanly and fires onFinish once', () => {
    const outcomes: DuplexEndOutcome[] = [];
    const tracker = new DuplexEndTracker((o) => outcomes.push(o));
    // First direction half-closes; hook synchronously hits an error and cancels.
    tracker.endRemote(() => {
      expect(tracker.state).toEqual({ phase: 'remote_ended' });
      tracker.cancel({ cancelStream: true, reason: 'write error on end' });
    });
    expect(tracker.state.phase).toBe('cancelled');
    expect(outcomes).toEqual([{ kind: 'cancelled', cancelStream: true, code: CancelCode.CANCELLED, reason: 'write error on end' }]);
  });

  test('completing half-close still invokes onFinish when half-close hook throws', () => {
    const outcomes: DuplexEndOutcome[] = [];
    const tracker = new DuplexEndTracker((o) => outcomes.push(o));
    tracker.endLocal();
    expect(() =>
      tracker.endRemote(() => {
        throw new Error('end threw');
      }),
    ).toThrow('end threw');
    expect(tracker.state).toEqual({ phase: 'closed' });
    expect(outcomes).toEqual([{ kind: 'closed' }]);
  });

  test('pure state helpers preserve immutability and predicates', () => {
    const s0 = createDuplexEndState();
    expect(isDuplexFinished(s0)).toBe(false);
    expect(isDuplexLocalEnded(s0)).toBe(false);
    expect(isDuplexRemoteEnded(s0)).toBe(false);

    const s1 = endDuplexLocal(s0);
    expect(s1).toEqual({ state: { phase: 'local_ended' }, halfClosed: true, completed: false });
    const s2 = cancelDuplex(s1.state, { cancelStream: false, reason: 'peer' });
    expect(s2.cancelled).toBe(true);
    expect(isDuplexFinished(s2.state)).toBe(true);
    expect(isDuplexLocalEnded(s2.state)).toBe(false);
    expect(endDuplexRemote(s2.state).halfClosed).toBe(false);
  });
});
