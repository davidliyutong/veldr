// Unit tests for shared adapter SessionLifecycle and adapter-specific single-turn
// lifecycle transitions (Codex, Claude, Pi).
import { describe, expect, test } from 'bun:test';
import { Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import {
  SessionLifecycle,
  beginSessionClose,
  beginSessionRestart,
  completeSessionRestart,
  createSessionPhase,
  finishSession,
  isSessionClosing,
  isSessionEnded,
  isSessionLive,
  isSessionRestarting,
  isSessionStopping,
  sessionError,
} from '../session-lifecycle.ts';
import {
  CodexTurnLifecycle,
  acceptCodexTurnSteer,
  attachCodexTurnId,
  beginCompactTurn,
  beginPromptTurn,
  codexSteerableTurnId,
  codexTurnSeq,
  completeCodexTurn,
  createCodexTurn,
  matchCodexTurnUserMessage,
  recordCodexTurnSteer,
  rejectCodexTurnSteer,
  rollbackCodexTurnStart,
  setCodexTurnInterruptPolicy,
} from '../codex/lifecycle.ts';
import {
  ClaudeTurnLifecycle,
  beginClaudeTurn,
  confirmClaudeTurn,
  createClaudeTurn,
  endClaudeTurn,
  isClaudeTurnActive,
  isClaudeTurnConfirmed,
} from '../claude/lifecycle.ts';
import { beginPiTurn, beginPiTurnCancel, createPiTurn, finishPiTurn, notePiTurnStopReason, rotatePiTurnMessage } from '../pi/adapter.ts';

describe('SessionLifecycle', () => {
  test('live -> restarting -> live and close during restart aborts and transitions to closing on completion', () => {
    const lc = new SessionLifecycle();
    expect(lc.isLive).toBe(true);
    expect(lc.isStopping).toBe(false);
    expect(lc.error).toBeUndefined();

    const r1 = lc.beginRestart();
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(lc.isRestarting).toBe(true);
    expect(lc.isLive).toBe(false);
    expect(lc.isClosing).toBe(false);
    expect(lc.beginRestart()).toEqual({ ok: false, reason: 'restarting' });

    // Close requested mid-restart aborts restart signal while keeping restarting phase until owner finishes cleanup.
    lc.beginClose();
    expect(r1.abort.signal.aborted).toBe(true);
    expect(lc.isRestarting).toBe(true);
    expect(lc.isClosing).toBe(true);
    expect(lc.isStopping).toBe(true);

    // Completing restart transitions directly into closing, and finish suppresses exit error.
    lc.completeRestart();
    expect(lc.phase.kind).toBe('closing');
    const ended = lc.finish({ code: Code.Ended, message: 'exited' });
    expect(ended).toEqual({ changed: true, error: undefined });
    expect(lc.isEnded).toBe(true);
    expect(lc.error).toBeUndefined();
    expect(lc.finish({ code: Code.Failed, message: 'late' }).changed).toBe(false);
  });

  test('pure phase transitions preserve live exit error and keep ended terminal', () => {
    let phase = createSessionPhase();
    expect(isSessionLive(phase)).toBe(true);

    const started = beginSessionRestart(phase);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    phase = completeSessionRestart(started.next);
    expect(isSessionLive(phase)).toBe(true);
    expect(isSessionRestarting(phase)).toBe(false);

    const err = { code: Code.Ended, message: 'process crashed' };
    const finished = finishSession(phase, err);
    expect(finished.changed).toBe(true);
    phase = finished.next;
    expect(isSessionEnded(phase)).toBe(true);
    expect(isSessionStopping(phase)).toBe(true);
    expect(isSessionClosing(phase)).toBe(false);
    expect(sessionError(phase)).toEqual(err);

    // Terminal ended rejects restart and ignores close/finish.
    expect(beginSessionRestart(phase)).toEqual({ ok: false, reason: 'stopping' });
    expect(beginSessionClose(phase)).toBe(phase);
    expect(finishSession(phase, undefined).changed).toBe(false);
  });
});

describe('CodexTurnLifecycle', () => {
  test('prompt turn echo, mid-turn steering, interrupt policy, and atomic completion', () => {
    const msg1 = { content: [{ type: 'text', text: 'steer-1' }], message: 'm1', clientId: 'c1' };
    const msg2 = { content: [{ type: 'text', text: 'steer-2' }], message: 'm2', clientId: 'c2' };
    const msg3 = { content: [{ type: 'text', text: 'steer-3' }], message: 'm3', clientId: 'c3' };
    const msg4 = { content: [{ type: 'text', text: 'steer-4' }], message: 'm4', clientId: 'c4' };
    const turn = new CodexTurnLifecycle();

    // Setting interrupt policy while idle does not leak into the next turn.
    expect(turn.seq).toBe(0);
    turn.setInterruptPolicy('keep');
    turn.beginPrompt('default', 'p1');
    const seq1 = turn.seq;
    expect(turn.isActive).toBe(true);
    expect(seq1).toBeGreaterThan(0);
    expect(turn.mode).toBe('default');
    expect(turn.steerableTurnId).toBeNull();

    // turn/start reply attaches turn id and enables steering while preserving seq.
    turn.attachTurnId('t1', 'reply');
    expect(turn.seq).toBe(seq1);
    expect(turn.steerableTurnId).toBe('t1');

    // Prompt echo matches once; steered echo settles even while still 'sending'.
    turn.recordSteer(msg1);
    turn.recordSteer(msg2);
    expect(turn.steerCount).toBe(2);
    expect(turn.matchUserMessage('p1')).toEqual({ action: 'skip' });
    expect(turn.matchUserMessage('m2')).toEqual({ action: 'steer', message: msg2 });
    expect(turn.steerCount).toBe(1);
    expect(turn.acceptSteer('m2')).toBe('told');
    expect(turn.rejectSteer('m2')).toBe(false);

    // Failed steer removal reports true once, then false once already absent.
    expect(turn.rejectSteer('m1')).toBe(true);
    expect(turn.rejectSteer('m1')).toBe(false);

    // Accepted steers without echo report in taken on completion; unanswered steers stay out of taken and settle on their own RPC.
    turn.recordSteer(msg1);
    expect(turn.acceptSteer('m1')).toBe('in-turn');
    expect(turn.acceptSteer('m1')).toBe('in-turn');
    turn.recordSteer(msg3);
    turn.recordSteer(msg4);
    expect(turn.steerCount).toBe(3);
    turn.setInterruptPolicy('drain');
    const completed = turn.complete();
    expect(completed).toEqual({
      wasActive: true,
      turnId: 't1',
      taken: [msg1],
      interruptPolicy: 'drain',
    });
    expect(turn.isActive).toBe(false);
    expect(turn.seq).toBe(0);
    expect(turn.turnId).toBe('');
    expect(turn.mode).toBe('');
    expect(turn.steerCount).toBe(0);

    // Unanswered steers settle after turn completion via acceptSteer/rejectSteer.
    expect(turn.acceptSteer('m3')).toBe('turn-ended');
    expect(turn.acceptSteer('m3')).toBe('told');
    expect(turn.rejectSteer('m4')).toBe(true);
    expect(turn.rejectSteer('m4')).toBe(false);

    // Subsequent turns and unsolicited notifications allocate strictly increasing distinct seqs.
    turn.beginCompact();
    const seq2 = turn.seq;
    expect(seq2).toBeGreaterThan(seq1);
    turn.complete();
    expect(turn.seq).toBe(0);
    turn.attachTurnId('t-unsolicited', 'notification');
    const seq3 = turn.seq;
    expect(seq3).toBeGreaterThan(seq2);
    turn.attachTurnId('t-unsolicited', 'notification');
    expect(turn.seq).toBe(seq3);
    turn.complete();
    expect(turn.seq).toBe(0);
  });

  test('compact turn is never steerable and only rolls back while unidentified', () => {
    let t = createCodexTurn();
    expect(codexTurnSeq(t)).toBe(0);
    t = beginCompactTurn(1);
    expect(codexTurnSeq(t)).toBe(1);
    expect(codexSteerableTurnId(t)).toBeNull();
    expect(rollbackCodexTurnStart(t, true).kind).toBe('idle');

    t = beginCompactTurn(2);
    t = attachCodexTurnId(t, 't-compact', 'notification', 0);
    expect(codexTurnSeq(t)).toBe(2);
    expect(codexSteerableTurnId(t)).toBeNull();
    // Already identified via turn/started: rollback preserves active compaction turn.
    expect(rollbackCodexTurnStart(t, true)).toBe(t);
    expect(setCodexTurnInterruptPolicy(t, 'keep').kind).toBe('compact');
    expect(recordCodexTurnSteer(t, { content: [], message: 'm', clientId: '' })).toBe(t);
    expect(acceptCodexTurnSteer(t, 'm').matched).toBe(false);
    expect(rejectCodexTurnSteer(t, 'm').removed).toBe(false);
    expect(matchCodexTurnUserMessage(t, 'x').action).toBe('user');
    expect(completeCodexTurn(t)).toEqual({
      next: { kind: 'idle' },
      wasActive: true,
      turnId: 't-compact',
      taken: [],
      unanswered: [],
      interruptPolicy: 'cancel',
    });

    // Prompt rollback unconditionally resets to idle; unsolicited notification starts a prompt turn.
    const p = beginPromptTurn('plan', 'p0', 3);
    expect(codexTurnSeq(p)).toBe(3);
    expect(rollbackCodexTurnStart(p, false).kind).toBe('idle');
    const unsolicited = attachCodexTurnId(createCodexTurn(), 't-unsolicited', 'notification', 4);
    expect(unsolicited.kind).toBe('prompt');
    expect(codexTurnSeq(unsolicited)).toBe(4);
    expect(codexSteerableTurnId(unsolicited)).toBe('t-unsolicited');
  });
});

describe('ClaudeTurnLifecycle', () => {
  test('starting vs running confirmation prevents premature idle and tracks interrupt guard separately', () => {
    const turn = new ClaudeTurnLifecycle();
    expect(turn.isActive).toBe(false);
    expect(turn.isConfirmed).toBe(false);
    expect(turn.isBusy).toBe(false);

    turn.begin();
    expect(turn.isActive).toBe(true);
    expect(turn.isConfirmed).toBe(false);

    // Program confirmation moves starting -> running without emitting a second start.
    expect(turn.confirm()).toBe(false);
    expect(turn.isConfirmed).toBe(true);
    expect(turn.confirm()).toBe(false);

    // Interrupt handoff stays busy across turn end until replacement completes.
    expect(turn.beginInterrupt()).toBe(true);
    expect(turn.beginInterrupt()).toBe(false);
    expect(turn.end()).toBe(true);
    expect(turn.isActive).toBe(false);
    expect(turn.isConfirmed).toBe(false);
    expect(turn.isBusy).toBe(true);

    turn.endInterrupt();
    expect(turn.isBusy).toBe(false);

    // Unsolicited program activity confirms directly from idle -> running.
    expect(turn.confirm()).toBe(true);
    expect(turn.isConfirmed).toBe(true);
    expect(turn.end()).toBe(true);
    expect(turn.end()).toBe(false);

    // Pure helpers match class transitions.
    let s = createClaudeTurn();
    expect(isClaudeTurnActive(s)).toBe(false);
    s = beginClaudeTurn();
    expect(isClaudeTurnActive(s)).toBe(true);
    expect(isClaudeTurnConfirmed(s)).toBe(false);
    s = confirmClaudeTurn(s).next;
    expect(isClaudeTurnConfirmed(s)).toBe(true);
    expect(endClaudeTurn(s).ended).toBe(true);
  });
});

describe('PiTurn', () => {
  test('running -> cancelling overrides stopReason and rotates message ids only while active', () => {
    let t = createPiTurn();
    expect(finishPiTurn(t)).toBeNull();
    expect(rotatePiTurnMessage(t, 'ignored')).toBe(t);

    t = beginPiTurn('m1');
    t = rotatePiTurnMessage(t, 'm2');
    t = notePiTurnStopReason(t, 'max_tokens');
    expect(finishPiTurn(t)).toEqual({ next: { kind: 'idle' }, reason: 'max_tokens' });

    t = beginPiTurn('m3');
    t = notePiTurnStopReason(t, 'max_tokens');
    t = beginPiTurnCancel(t);
    // Late assistant stopReason while cancelling does not override cancelled.
    t = notePiTurnStopReason(t, 'end_turn');
    expect(finishPiTurn(t)).toEqual({ next: { kind: 'idle' }, reason: 'cancelled' });
  });
});
