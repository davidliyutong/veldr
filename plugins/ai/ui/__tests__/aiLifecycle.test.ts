// @vitest-environment jsdom
// Focused unit tests for the AI overlay cancellation, speech client, and dictation
// start/stop discriminated-union lifecycles.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySession, useAccess } from '../../../../renderer/src/platform/access';
import { useStore } from '../../../../renderer/src/state/store';
import { readyMachine } from '@test/hub';
import { bindRepoTasks, MAX_SETTLED, repoTasks, taskKey } from '../repoTasks';
import {
  cancelOverlayRequest,
  completeOverlayRequest,
  failOverlayRequest,
  overlayRequest,
  startOverlayRequest,
  useAi,
  type OverlayRequest,
} from '../state';
import { beginSpeechClientStop, closeSpeechClient, createSpeechClientLifecycle, startSpeechSession } from '../speechClient';
import {
  beginDictationConnect,
  beginDictationEnd,
  beginDictationFlush,
  beginDictationSwitch,
  createDictationLifecycle,
  endDictation,
  failDictationTarget,
  hasDictationSession,
  isDictationBusy,
  isDictationLive,
  isDictationVisible,
  lifecycleOf,
  markDictationAutoPaused,
  markDictationListening,
  pauseDictation,
  restoreDictationPaused,
} from '../dictation';

afterEach(() => {
  useAi.getState().closeOverlay();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('overlay request lifecycle', () => {
  const baseReq: OverlayRequest = {
    task: 'explain',
    text: 'const x = 1;',
    filePath: '/repo/a.ts',
    codeLanguage: 'typescript',
    surrounding: { before: 'a', after: 'b' },
    targetLanguage: 'en',
  };

  it('transitions running -> ready | error | cancelled and never overwrites settled states', () => {
    const running = startOverlayRequest(baseReq);
    expect(running.status).toBe('running');

    const ready = completeOverlayRequest(running, { result: 'ok', provider: 'openai', model: 'gpt-5', fallback: true });
    expect(ready).toMatchObject({ status: 'ready', result: 'ok', provider: 'openai', model: 'gpt-5', fallback: true });
    // Cancelling, failing or completing an already-ready overlay is a no-op.
    expect(cancelOverlayRequest(ready)).toBe(ready);
    expect(failOverlayRequest(ready, { error: 'boom' })).toBe(ready);
    expect(completeOverlayRequest(ready, { result: 'late' })).toBe(ready);

    const errored = failOverlayRequest(running, { error: 'bad', errorCode: 'no_model' });
    expect(errored).toMatchObject({ status: 'error', error: 'bad', errorCode: 'no_model' });
    expect(cancelOverlayRequest(errored)).toBe(errored);
    expect(completeOverlayRequest(errored, { result: 'late' })).toBe(errored);

    const cancelled = cancelOverlayRequest(running);
    expect(cancelled).toMatchObject({ status: 'cancelled', task: 'explain', text: 'const x = 1;' });
    expect(completeOverlayRequest(cancelled, { result: 'late' })).toBe(cancelled);
    expect(failOverlayRequest(cancelled, { error: 'late' })).toBe(cancelled);
    expect(cancelOverlayRequest(cancelled)).toBe(cancelled);

    expect(cancelOverlayRequest(undefined)).toBeUndefined();
    expect(completeOverlayRequest(undefined, { result: 'x' })).toBeUndefined();
    expect(failOverlayRequest(undefined, { error: 'x' })).toBeUndefined();
  });

  it('strips outcome fields when extracting the request for regenerate or language change', () => {
    const ready = completeOverlayRequest(startOverlayRequest(baseReq), {
      result: 'answer',
      provider: 'openai',
      model: 'gpt-5',
      fallback: true,
    })!;
    const next = startOverlayRequest(overlayRequest(ready));
    expect(next).toEqual({ ...baseReq, status: 'running' });
    expect('result' in next).toBe(false);
    expect('provider' in next).toBe(false);
    expect('model' in next).toBe(false);
    expect('fallback' in next).toBe(false);
  });

  it('cancelOverlay in the store leaves a completed overlay intact', () => {
    const ready = completeOverlayRequest(startOverlayRequest(baseReq), { result: 'kept', provider: 'openai', model: 'm' })!;
    useAi.setState({ overlay: ready });
    useAi.getState().cancelOverlay();
    expect(useAi.getState().overlay).toBe(ready);
  });
});

describe('speech client lifecycle', () => {
  it('enforces streaming -> stopping -> closed transitions and returns stop payload on close', () => {
    const resolve = vi.fn();
    const promise = Promise.resolve('');
    const timer = {} as ReturnType<typeof setTimeout>;

    const streaming = createSpeechClientLifecycle();
    expect(streaming.phase).toBe('streaming');

    const stopping = beginSpeechClientStop(streaming, { resolve, promise, timer });
    expect(stopping.transitioned).toBe(true);
    expect(stopping.state.phase).toBe('stopping');
    // Second stop while already stopping does not transition and preserves the existing promise.
    const dupStop = beginSpeechClientStop(stopping.state, { resolve: vi.fn(), promise: Promise.resolve('other'), timer });
    expect(dupStop.transitioned).toBe(false);
    expect(dupStop.state).toBe(stopping.state);

    const closedFromStopping = closeSpeechClient(stopping.state);
    expect(closedFromStopping).toEqual({ transitioned: true, state: { phase: 'closed' }, from: 'stopping', resolve, timer });
    expect(closeSpeechClient(closedFromStopping.state)).toEqual({ transitioned: false, state: { phase: 'closed' } });
    expect(beginSpeechClientStop(closedFromStopping.state, { resolve, promise, timer }).transitioned).toBe(false);

    const closedFromStreaming = closeSpeechClient(streaming);
    expect(closedFromStreaming).toEqual({ transitioned: true, state: { phase: 'closed' }, from: 'streaming' });
  });

  it('reuses the pending stop promise on duplicate stop() and suppresses onError on close while stopping', async () => {
    const sent: unknown[] = [];
    const onError = vi.fn();
    const onFinal = vi.fn();

    class FakeAudioContext {
      state = 'running';
      destination = {};
      audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    }
    class FakeWorkletNode {
      port = { onmessage: null as ((ev: MessageEvent) => void) | null, close: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);

    const makeSock = () => ({
      readyState: WebSocket.OPEN,
      binaryType: 'arraybuffer',
      onopen: null as (() => void) | null,
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as (() => void) | null,
      send: (d: unknown) => sent.push(d),
      close: vi.fn(),
    });

    const sock1 = makeSock();
    const s1 = await startSpeechSession(
      { onFinal, onError },
      {
        openSocket: () => sock1 as unknown as WebSocket,
        getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      },
    );
    const p1 = s1.stop();
    const p2 = s1.stop();
    expect(p2).toBe(p1);
    expect(sent.filter((m) => m === JSON.stringify({ t: 'stop' }))).toHaveLength(1);
    sock1.onmessage?.({ data: JSON.stringify({ t: 'final', text: 'hello' }) } as MessageEvent);
    expect(await Promise.all([p1, p2])).toEqual(['hello', 'hello']);
    expect(onFinal).toHaveBeenCalledWith('hello');
    expect(onError).not.toHaveBeenCalled();
    // Already closed: subsequent stop returns empty string immediately.
    expect(await s1.stop()).toBe('');

    // Closing while stopping does not invoke onError and resolves the stop promise with ''.
    const sock2 = makeSock();
    const s2 = await startSpeechSession(
      { onError },
      {
        openSocket: () => sock2 as unknown as WebSocket,
        getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      },
    );
    const p3 = s2.stop();
    sock2.onclose?.();
    expect(await p3).toBe('');
    expect(onError).not.toHaveBeenCalled();

    // Cancelling while stopping sends cancel, closes the socket, and settles stop() immediately.
    sent.length = 0;
    const sock3 = makeSock();
    const s3 = await startSpeechSession(
      { onError },
      {
        openSocket: () => sock3 as unknown as WebSocket,
        getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
      },
    );
    const p4 = s3.stop();
    s3.cancel();
    expect(sent).toEqual([JSON.stringify({ t: 'stop' }), JSON.stringify({ t: 'cancel' })]);
    expect(sock3.close).toHaveBeenCalledWith(1000);
    expect(await p4).toBe('');
    expect(onError).not.toHaveBeenCalled();
  });

  it('aborts startup immediately during addModule, stopping mic tracks and never opening a socket', async () => {
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const openSocket = vi.fn();
    let onModuleEntered!: () => void;
    const moduleEntered = new Promise<void>((r) => {
      onModuleEntered = r;
    });
    let resolveModule!: () => void;
    let modulePromise!: Promise<void>;
    let resolveGetUserMedia!: (s: MediaStream) => void;

    class HangingAudioContext {
      state = 'running';
      destination = {};
      audioWorklet = {
        addModule: vi.fn(() => {
          onModuleEntered();
          modulePromise = new Promise<void>((r) => {
            resolveModule = r;
          });
          return modulePromise;
        }),
      };
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
      resume = vi.fn().mockResolvedValue(undefined);
      close = ctxClose;
    }
    vi.stubGlobal('AudioContext', HangingAudioContext);

    const ac = new AbortController();
    const starting = startSpeechSession(
      {},
      {
        openSocket,
        getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }) as unknown as MediaStream,
      },
      ac.signal,
    );
    await moduleEntered;
    expect(trackStop).not.toHaveBeenCalled();

    ac.abort();
    // Mic tracks stop synchronously on abort, before addModule ever resolves.
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(ctxClose).toHaveBeenCalledTimes(1);
    await expect(starting).rejects.toThrow();

    resolveModule();
    await modulePromise;
    expect(openSocket).not.toHaveBeenCalled();

    // If getUserMedia itself resolves after abort, its returned tracks are stopped immediately.
    const lateTrackStop = vi.fn();
    const ac2 = new AbortController();
    let lateMediaPromise!: Promise<MediaStream>;
    const starting2 = startSpeechSession(
      {},
      {
        openSocket,
        getUserMedia: () => {
          lateMediaPromise = new Promise<MediaStream>((r) => {
            resolveGetUserMedia = r;
          });
          return lateMediaPromise;
        },
      },
      ac2.signal,
    );
    ac2.abort();
    await expect(starting2).rejects.toThrow();
    resolveGetUserMedia({ getTracks: () => [{ stop: lateTrackStop }] } as unknown as MediaStream);
    await lateMediaPromise;
    expect(lateTrackStop).toHaveBeenCalledTimes(1);
    expect(openSocket).not.toHaveBeenCalled();

    // Microtask race: abort firing between getUserMedia resolution and Promise.race resumption still stops tracks.
    const raceTrackStop = vi.fn();
    const ac3 = new AbortController();
    let resolveRaceMedia!: (s: MediaStream) => void;
    const starting3 = startSpeechSession(
      {},
      {
        openSocket,
        getUserMedia: () =>
          new Promise<MediaStream>((r) => {
            resolveRaceMedia = r;
          }),
      },
      ac3.signal,
    );
    resolveRaceMedia({ getTracks: () => [{ stop: raceTrackStop }] } as unknown as MediaStream);
    void Promise.resolve().then(() => ac3.abort());
    await expect(starting3).rejects.toThrow();
    expect(raceTrackStop).toHaveBeenCalledTimes(1);
    expect(openSocket).not.toHaveBeenCalled();
  });
});

describe('dictation start/stop lifecycle', () => {
  it('enforces mutually exclusive phases and auto-pause transitions', () => {
    const idle = createDictationLifecycle();
    expect(isDictationVisible(idle.phase)).toBe(false);
    expect(hasDictationSession(idle.phase)).toBe(false);
    expect(isDictationLive(idle.phase)).toBe(false);
    expect(isDictationBusy(idle.phase)).toBe(false);
    expect(endDictation(idle).transitioned).toBe(false);
    expect(pauseDictation(idle).transitioned).toBe(false);
    expect(beginDictationFlush(idle).transitioned).toBe(false);
    expect(beginDictationSwitch(idle).transitioned).toBe(false);
    expect(markDictationListening(idle).transitioned).toBe(false);

    // No-target error from idle, then connecting once a target is available.
    const err = failDictationTarget(idle);
    expect(err).toEqual({ transitioned: true, state: { phase: 'error' } });
    expect(isDictationVisible(err.state.phase)).toBe(true);
    expect(hasDictationSession(err.state.phase)).toBe(false);
    expect(isDictationBusy(err.state.phase)).toBe(false);
    expect(restoreDictationPaused(err.state).transitioned).toBe(false);
    expect(beginDictationSwitch(err.state).transitioned).toBe(false);

    const connecting = beginDictationConnect(err.state);
    expect(connecting).toEqual({ transitioned: true, state: { phase: 'connecting' } });
    expect(isDictationLive(connecting.state.phase)).toBe(true);
    expect(hasDictationSession(connecting.state.phase)).toBe(true);
    expect(isDictationBusy(connecting.state.phase)).toBe(false);
    expect(failDictationTarget(connecting.state).transitioned).toBe(false);
    expect(beginDictationConnect(connecting.state).transitioned).toBe(false);
    expect(beginDictationSwitch(connecting.state)).toEqual({ transitioned: true, state: { phase: 'switching' } });

    const listening = markDictationListening(connecting.state);
    expect(listening).toEqual({ transitioned: true, state: { phase: 'listening' } });
    expect(isDictationBusy(listening.state.phase)).toBe(false);
    expect(markDictationListening(listening.state).transitioned).toBe(false);
    expect(markDictationAutoPaused(listening.state).transitioned).toBe(false);

    const flushing = beginDictationFlush(listening.state);
    expect(flushing).toEqual({ transitioned: true, state: { phase: 'flushing' } });
    expect(isDictationLive(flushing.state.phase)).toBe(false);
    expect(hasDictationSession(flushing.state.phase)).toBe(true);
    expect(isDictationBusy(flushing.state.phase)).toBe(true);
    expect(beginDictationFlush(flushing.state).transitioned).toBe(false);
    // Resuming from flushing-for-pause is allowed so push-to-talk can overlap the next recording.
    expect(beginDictationConnect(flushing.state)).toEqual({ transitioned: true, state: { phase: 'connecting' } });

    // Exclusive target-switch handoff rejects connect/flush/auto-pause, allows pause and end.
    const switching = beginDictationSwitch(flushing.state);
    expect(switching).toEqual({ transitioned: true, state: { phase: 'switching' } });
    expect(isDictationLive(switching.state.phase)).toBe(false);
    expect(hasDictationSession(switching.state.phase)).toBe(true);
    expect(isDictationVisible(switching.state.phase)).toBe(true);
    expect(isDictationBusy(switching.state.phase)).toBe(true);
    expect(lifecycleOf({ phase: 'switching', extra: 'ignored' } as never)).toEqual({ phase: 'switching' });
    expect(beginDictationSwitch(switching.state).transitioned).toBe(false);
    expect(beginDictationConnect(switching.state).transitioned).toBe(false);
    expect(beginDictationFlush(switching.state).transitioned).toBe(false);
    expect(markDictationListening(switching.state).transitioned).toBe(false);
    expect(markDictationAutoPaused(switching.state).transitioned).toBe(false);
    expect(failDictationTarget(switching.state).transitioned).toBe(false);
    expect(restoreDictationPaused(switching.state).transitioned).toBe(false);
    expect(pauseDictation(switching.state)).toEqual({ transitioned: true, state: { phase: 'paused', auto: false } });
    expect(beginDictationEnd(switching.state)).toEqual({ transitioned: true, state: { phase: 'ending' } });
    expect(endDictation(switching.state)).toEqual({ transitioned: true, state: { phase: 'idle' } });

    const ending = beginDictationEnd(flushing.state);
    expect(ending).toEqual({ transitioned: true, state: { phase: 'ending' } });
    expect(isDictationLive(ending.state.phase)).toBe(false);
    expect(hasDictationSession(ending.state.phase)).toBe(true);
    expect(isDictationBusy(ending.state.phase)).toBe(true);
    expect(beginDictationConnect(ending.state).transitioned).toBe(false);
    expect(beginDictationSwitch(ending.state).transitioned).toBe(false);
    expect(beginDictationEnd(ending.state).transitioned).toBe(false);
    expect(pauseDictation(ending.state).transitioned).toBe(false);
    expect(endDictation(ending.state)).toEqual({ transitioned: true, state: { phase: 'idle' } });

    const paused = pauseDictation(flushing.state);
    expect(paused).toEqual({ transitioned: true, state: { phase: 'paused', auto: false } });
    expect(isDictationBusy(paused.state.phase)).toBe(false);
    expect(pauseDictation(paused.state).transitioned).toBe(false);
    expect(beginDictationSwitch(paused.state)).toEqual({ transitioned: true, state: { phase: 'switching' } });
    // lifecycleOf strips extra fields while preserving phase and paused.auto.
    expect(lifecycleOf({ phase: 'paused', auto: true, extra: 'ignored' } as never)).toEqual({ phase: 'paused', auto: true });
    expect(lifecycleOf({ phase: 'paused', auto: false, extra: 'ignored' } as never)).toEqual({ phase: 'paused', auto: false });

    const autoPaused = markDictationAutoPaused(paused.state);
    expect(autoPaused).toEqual({ transitioned: true, state: { phase: 'paused', auto: true } });
    expect(markDictationAutoPaused(autoPaused.state).transitioned).toBe(false);
    expect(beginDictationSwitch(autoPaused.state)).toEqual({ transitioned: true, state: { phase: 'switching' } });
    // Manual pause resets auto back to false.
    expect(pauseDictation(autoPaused.state)).toEqual({ transitioned: true, state: { phase: 'paused', auto: false } });

    // Resuming from auto-paused enters connecting without carrying auto.
    const resumed = beginDictationConnect(autoPaused.state);
    expect(resumed).toEqual({ transitioned: true, state: { phase: 'connecting' } });

    // Restoring only works from idle.
    expect(restoreDictationPaused(resumed.state).transitioned).toBe(false);
    const ended = endDictation(resumed.state);
    expect(ended).toEqual({ transitioned: true, state: { phase: 'idle' } });
    expect(restoreDictationPaused(ended.state)).toEqual({ transitioned: true, state: { phase: 'paused', auto: false } });
  });
});

describe('repoTasks authority delegation', () => {
  const initialAccess = useAccess.getState();

  afterEach(() => {
    useAccess.setState(initialAccess, true);
    useStore.setState({ machines: {}, order: [] });
  });

  it('retires only affected machine tasks on removal or replacement, and all tasks on access change or unbind', () => {
    type TaskState = { kind: 'running' } | { kind: 'done'; text: string };
    useStore.setState({
      machines: {
        m1: readyMachine('m1', { target: 'host-1' }),
        m2: readyMachine('m2', { target: 'host-2' }),
      },
      order: ['m1', 'm2'],
    });
    const tasks = repoTasks<TaskState>((s) => s.kind === 'running');
    const unbind = bindRepoTasks();
    try {
      const k1 = taskKey('m1', '/repo-a');
      const k2 = taskKey('m2', '/repo-b');
      const sig1 = tasks.start(k1, { kind: 'running' });
      const sig2 = tasks.start(k2, { kind: 'running' });

      // Replacing m1's target retires only m1's task.
      useStore.getState().upsertMachine(readyMachine('m1', { target: 'host-1-new' }));
      expect(sig1.aborted).toBe(true);
      expect(tasks.get(k1)).toBeUndefined();
      expect(sig2.aborted).toBe(false);
      expect(tasks.get(k2)).toEqual({ kind: 'running' });

      // stop() aborts the signal while keeping the domain state; end() clears both.
      const sig1b = tasks.start(k1, { kind: 'running' });
      tasks.stop(k1);
      expect(sig1b.aborted).toBe(true);
      expect(tasks.get(k1)).toEqual({ kind: 'running' });
      tasks.end(k1);
      expect(tasks.get(k1)).toBeUndefined();

      // Access identity change retires all machines' tasks.
      applySession({ user: 'other' });
      expect(sig2.aborted).toBe(true);
      expect(tasks.get(k2)).toBeUndefined();

      // MAX_SETTLED evicts oldest settled entries while preserving running entries.
      const liveKey = taskKey('m2', '/live');
      const liveSig = tasks.start(liveKey, { kind: 'running' });
      for (let i = 0; i < MAX_SETTLED + 2; i++) {
        const sk = taskKey('m2', `/settled-${i}`);
        tasks.start(sk, { kind: 'running' });
        tasks.update(sk, () => ({ kind: 'done', text: String(i) }));
      }
      expect(tasks.get(liveKey)).toEqual({ kind: 'running' });
      expect(liveSig.aborted).toBe(false);
      expect(tasks.get(taskKey('m2', '/settled-0'))).toBeUndefined();
      expect(tasks.get(taskKey('m2', `/settled-${MAX_SETTLED + 1}`))).toEqual({ kind: 'done', text: String(MAX_SETTLED + 1) });
    } finally {
      unbind();
    }

    // After unbinding, rebinding re-enables task starts cleanly.
    const rebind = bindRepoTasks();
    try {
      const k = taskKey('m2', '/after-rebind');
      const sig = tasks.start(k, { kind: 'running' });
      expect(sig.aborted).toBe(false);
      expect(tasks.get(k)).toEqual({ kind: 'running' });
    } finally {
      rebind();
    }
  });
});
