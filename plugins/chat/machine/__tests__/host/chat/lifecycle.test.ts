import { describe, expect, test } from 'bun:test';
import * as chat from '../../../../../../backend/shared/proto/chatproto/index.ts';
import type { Session } from '../../../adapter.ts';
import {
  CHAT_TRANSITIONS,
  ChatLifecycle,
  InvalidChatTransitionError,
  assertTransition,
  canTransition,
  deriveChatState,
  type ChatPhaseKind,
} from '../../../host/chat/lifecycle.ts';

const fakeSession = (id = 's1'): Session => ({
  id,
  pid: 0,
  prompt: async () => {},
  cancel: async () => {},
  cancelQueued: async () => {},
  setConfig: async () => {},
  compact: async () => {},
  close: async () => {},
  done: new Promise(() => {}),
});

describe('ChatPhase transition table and guards', () => {
  const ALL_PHASES: ChatPhaseKind[] = ['idle', 'starting', 'active', 'rewinding', 'closing', 'stopped'];

  test('stopped is strictly terminal with zero outgoing transitions', () => {
    expect(CHAT_TRANSITIONS.stopped).toEqual([]);
    for (const to of ALL_PHASES) {
      expect(canTransition('stopped', to)).toBe(false);
      expect(() => assertTransition('stopped', to)).toThrow(InvalidChatTransitionError);
    }
  });

  test('transition table rejects illegal shortcuts', () => {
    expect(canTransition('idle', 'active')).toBe(false);
    expect(canTransition('closing', 'starting')).toBe(false);
    expect(canTransition('closing', 'active')).toBe(false);
    expect(canTransition('closing', 'rewinding')).toBe(false);
    expect(canTransition('starting', 'starting')).toBe(false);
    expect(canTransition('rewinding', 'rewinding')).toBe(false);
    expect(canTransition('idle', 'idle')).toBe(false);
  });

  test('normal lifecycle: idle -> starting -> active -> turn -> closing -> idle', () => {
    const lc = new ChatLifecycle(chat.State.Sleeping);
    expect(lc.phase.kind).toBe('idle');
    expect(lc.deriveState(false)).toBe(chat.State.Sleeping);
    expect(lc.gen).toBe(0);

    const st = lc.beginStart();
    expect(st.gen).toBe(1);
    expect(lc.phase.kind).toBe('starting');
    expect(lc.starting).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Starting);

    // Double start while starting is forbidden.
    expect(() => lc.beginStart()).toThrow(InvalidChatTransitionError);

    // Stale generation cannot complete start.
    const sess = fakeSession();
    expect(lc.completeStart(999, sess)).toBe(false);
    expect(lc.phase.kind).toBe('starting');

    expect(lc.completeStart(st.gen, sess)).toBe(true);
    expect(lc.phase.kind).toBe('active');
    expect(lc.sess).toBe(sess);
    expect(lc.starting).toBe(false);
    expect(lc.deriveState(false)).toBe(chat.State.Idle);
    expect(lc.deriveState(true)).toBe(chat.State.Waiting);

    // Turn starting and running transitions.
    lc.beginTurnStarting();
    expect(lc.isBusy(false)).toBe(true);
    lc.enterTurn();
    lc.endTurnStarting();
    expect(lc.turn).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Working);
    expect(lc.deriveState(true)).toBe(chat.State.Waiting);

    // Cannot enter rewind while turn is active.
    expect(() => lc.beginRewind(false)).toThrow(InvalidChatTransitionError);

    lc.exitTurn();
    expect(lc.turn).toBe(false);
    expect(lc.deriveState(false)).toBe(chat.State.Idle);

    // Await next queued turn.
    expect(lc.beginAwaitNext()).toBe(true);
    expect(lc.next).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Working);
    lc.markNextTaken();
    expect(lc.nextTaken).toBe(true);
    lc.endAwaitNext();
    expect(lc.next).toBe(false);

    // Detach walks active -> closing -> idle.
    const detached = lc.beginDetach(chat.State.Closed);
    expect(detached.sess).toBe(sess);
    expect(detached.wasTurn).toBe(false);
    expect(lc.phase.kind).toBe('closing');
    expect(lc.closing).toBe(true);
    expect(lc.gen).toBe(2);
    expect(lc.sess).toBeNull();

    lc.finishDetach(chat.State.Closed);
    expect(lc.phase.kind).toBe('idle');
    expect(lc.rest).toBe(chat.State.Closed);
    expect(lc.deriveState(false)).toBe(chat.State.Closed);
  });

  test('failed start returns to idle with Failed rest state and aborts Start signal', () => {
    const lc = new ChatLifecycle();
    const st = lc.beginStart();
    expect(st.abort.signal.aborted).toBe(false);
    expect(lc.failStart(st.gen, chat.State.Failed)).toBe(true);
    expect(st.abort.signal.aborted).toBe(true);
    expect(lc.phase.kind).toBe('idle');
    expect(lc.deriveState(false)).toBe(chat.State.Failed);
  });

  test('rewind on sleeping chat wakes through starting and returns cleanly to active', () => {
    const lc = new ChatLifecycle(chat.State.Sleeping);
    lc.beginRewind(false);
    expect(lc.phase.kind).toBe('rewinding');
    expect(lc.rewinding).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Sleeping);

    // Wake agent during rewind.
    const st = lc.beginStart();
    expect(lc.phase.kind).toBe('starting');
    expect(lc.rewinding).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Starting);

    const sess = fakeSession('rewound');
    expect(lc.completeStart(st.gen, sess)).toBe(true);
    expect(lc.phase.kind).toBe('rewinding');
    expect(lc.sess).toBe(sess);
    expect(lc.deriveState(false)).toBe(chat.State.Idle);

    lc.endRewind();
    expect(lc.phase.kind).toBe('active');
    expect(lc.sess).toBe(sess);
    expect(lc.rewinding).toBe(false);
  });

  test('rewind on turn 1 detaches session inside rewinding and ends in idle', () => {
    const lc = new ChatLifecycle();
    const st = lc.beginStart();
    const sess = fakeSession('turn1');
    lc.completeStart(st.gen, sess);

    lc.beginRewind(false);
    expect(lc.phase.kind).toBe('rewinding');
    const detached = lc.beginDetach(chat.State.Sleeping);
    expect(detached.sess).toBe(sess);
    expect(lc.phase.kind).toBe('rewinding');
    expect(lc.sess).toBeNull();
    lc.finishDetach(chat.State.Sleeping);
    expect(lc.phase.kind).toBe('rewinding');

    lc.endRewind();
    expect(lc.phase.kind).toBe('idle');
    expect(lc.rest).toBe(chat.State.Sleeping);
  });

  test('rewind wake failure restores rewinding with Failed rest and settles to idle Failed', () => {
    const lc = new ChatLifecycle(chat.State.Sleeping);
    lc.beginRewind(false);
    const st = lc.beginStart();
    expect(lc.failStart(st.gen, chat.State.Failed)).toBe(true);
    expect(lc.phase.kind).toBe('rewinding');
    expect(lc.deriveState(false)).toBe(chat.State.Failed);

    lc.endRewind();
    expect(lc.phase.kind).toBe('idle');
    expect(lc.deriveState(false)).toBe(chat.State.Failed);
  });

  test('cannot beginRewind while blocking pending permission waits', () => {
    const lc = new ChatLifecycle();
    const st = lc.beginStart();
    lc.completeStart(st.gen, fakeSession());
    expect(() => lc.beginRewind(true)).toThrow(InvalidChatTransitionError);
  });

  test('pending turn received during starting carries into active on completeStart', () => {
    const lc = new ChatLifecycle();
    const st = lc.beginStart();
    lc.enterTurn();
    expect(lc.turn).toBe(true);
    lc.completeStart(st.gen, fakeSession());
    expect(lc.phase.kind).toBe('active');
    expect(lc.turn).toBe(true);
    expect(lc.deriveState(false)).toBe(chat.State.Working);
  });

  test('terminal stopped state preserves deleted/hostStopped flags and blocks revival', () => {
    const lc = new ChatLifecycle(chat.State.Closed);
    lc.markDeleted();
    expect(lc.phase.kind).toBe('stopped');
    expect(lc.deleted).toBe(true);
    expect(lc.stopped).toBe(false);

    // Idempotent second terminal flag (e.g. host shutdown after delete).
    lc.markHostStopped();
    expect(lc.deleted).toBe(true);
    expect(lc.stopped).toBe(true);

    // Detach and endRewind are safe no-ops once stopped.
    expect(lc.beginDetach(chat.State.Closed)).toEqual({ sess: null, start: null, wasTurn: false });
    lc.endRewind();

    // Revival is forbidden.
    expect(() => lc.beginStart()).toThrow(InvalidChatTransitionError);
    expect(() => lc.beginRewind(false)).toThrow(InvalidChatTransitionError);
    expect(() => lc.beginTurnStarting()).toThrow(InvalidChatTransitionError);
    expect(() => lc.enterTurn()).toThrow(InvalidChatTransitionError);
  });

  test('deriveChatState handles all phase variants exhaustively', () => {
    expect(deriveChatState({ kind: 'idle', rest: '' }, false)).toBe(chat.State.Sleeping);
    expect(deriveChatState({ kind: 'idle', rest: chat.State.Failed }, false)).toBe(chat.State.Failed);
    expect(deriveChatState({ kind: 'closing', rest: '' }, false)).toBe(chat.State.Closed);
    expect(deriveChatState({ kind: 'stopped', deleted: true, hostStopped: false, rest: chat.State.Closed }, false)).toBe(chat.State.Closed);
  });
});
