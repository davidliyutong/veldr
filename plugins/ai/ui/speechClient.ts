// Live microphone PCM streaming client for GET /api/p/ai/speech/ws:
// captures 16 kHz mono Int16LE PCM via same-origin AudioWorklet
// (/ai-pcm-worklet.js, CSP-safe) and streams binary frames over openChannel
// (browser WebSocket or Electron PortSocket). Routes the worklet through a
// muted GainNode(0) to AudioContext.destination so WebKit/Safari and Chromium
// both pull audio frames reliably without speaker output. Releases microphone
// tracks, AudioContext, and Hub session immediately on stop, cancel, or disconnect.
import { host, SPEECH_WS_PATH } from '@host/desktop';
import { AiError, aiErrorText } from './api';

export interface SpeechClientCallbacks {
  onSegment?: (text: string) => void;
  onFinal?: (text: string) => void;
  onLevel?: (rms: number) => void;
  onError?: (message: string, code: string) => void;
}

export interface SpeechClientDeps {
  openSocket?: (path: string) => WebSocket;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  workletUrl?: string;
}

export interface SpeechSession {
  stop(): Promise<string>;
  cancel(): void;
}

export type SpeechClientPhase = 'streaming' | 'stopping' | 'closed';

export interface SpeechClientStreaming {
  readonly phase: 'streaming';
}

export interface SpeechClientStopPayload {
  readonly resolve: (text: string) => void;
  readonly promise: Promise<string>;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface SpeechClientStopping extends SpeechClientStopPayload {
  readonly phase: 'stopping';
}

export interface SpeechClientClosed {
  readonly phase: 'closed';
}

export type SpeechClientLifecycle = SpeechClientStreaming | SpeechClientStopping | SpeechClientClosed;

export type BeginSpeechClientStopResult =
  | { readonly transitioned: true; readonly state: SpeechClientStopping }
  | { readonly transitioned: false; readonly state: SpeechClientStopping | SpeechClientClosed };

export type CloseSpeechClientResult =
  | { readonly transitioned: true; readonly state: SpeechClientClosed; readonly from: 'streaming' }
  | {
      readonly transitioned: true;
      readonly state: SpeechClientClosed;
      readonly from: 'stopping';
      readonly resolve: (text: string) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | { readonly transitioned: false; readonly state: SpeechClientClosed };

const SPEECH_CLIENT_STREAMING: SpeechClientStreaming = Object.freeze({ phase: 'streaming' });
const SPEECH_CLIENT_CLOSED: SpeechClientClosed = Object.freeze({ phase: 'closed' });

/** Initial phase: capturing microphone audio and streaming frames to the hub. */
export function createSpeechClientLifecycle(): SpeechClientLifecycle {
  return SPEECH_CLIENT_STREAMING;
}

/** Transitions streaming -> stopping, attaching the stop waiter and timeout. */
export function beginSpeechClientStop(state: SpeechClientLifecycle, stopping: SpeechClientStopPayload): BeginSpeechClientStopResult {
  if (state.phase !== 'streaming') return { transitioned: false, state };
  return { transitioned: true, state: { phase: 'stopping', ...stopping } };
}

/** Transitions streaming or stopping -> closed, returning any pending stop waiter and timer. */
export function closeSpeechClient(state: SpeechClientLifecycle): CloseSpeechClientResult {
  if (state.phase === 'closed') return { transitioned: false, state };
  if (state.phase === 'stopping') {
    return { transitioned: true, state: SPEECH_CLIENT_CLOSED, from: 'stopping', resolve: state.resolve, timer: state.timer };
  }
  return { transitioned: true, state: SPEECH_CLIENT_CLOSED, from: 'streaming' };
}

export async function startSpeechSession(
  cb: SpeechClientCallbacks,
  deps: SpeechClientDeps = {},
  signal?: AbortSignal,
): Promise<SpeechSession> {
  const abortError = () => new AiError('cancelled', aiErrorText(new AiError('cancelled', 'cancelled')));
  if (signal?.aborted) throw abortError();

  const openSocket = deps.openSocket ?? ((path: string) => host().speech.openSocket(path));
  const getUserMedia =
    deps.getUserMedia ??
    ((c) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        return Promise.reject(new AiError('mic_unavailable', 'microphone unavailable'));
      }
      return navigator.mediaDevices.getUserMedia(c);
    });
  const workletUrl = deps.workletUrl ?? '/ai-pcm-worklet.js';

  let stream: MediaStream | undefined;
  let audioCtx: AudioContext | undefined;
  let sourceNode: MediaStreamAudioSourceNode | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let silentGain: GainNode | undefined;
  let ws: WebSocket | undefined;
  let lifecycle = createSpeechClientLifecycle();
  const stoppedStreams = new WeakSet<MediaStream>();

  const stopStream = (s: MediaStream) => {
    if (stoppedStreams.has(s)) return;
    stoppedStreams.add(s);
    for (const track of s.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
  };

  const releaseMic = () => {
    try {
      workletNode?.port.close();
      workletNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      silentGain?.disconnect();
    } catch {
      // ignore
    }
    try {
      sourceNode?.disconnect();
    } catch {
      // ignore
    }
    workletNode = undefined;
    silentGain = undefined;
    sourceNode = undefined;
    if (stream) {
      stopStream(stream);
      stream = undefined;
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = undefined;
      void ctx.close().catch(() => {});
    }
  };

  const cleanupAll = (sendCancel: boolean, finalText = '') => {
    const res = closeSpeechClient(lifecycle);
    if (!res.transitioned) return;
    lifecycle = res.state;
    if (res.from === 'stopping') clearTimeout(res.timer);
    releaseMic();
    if (ws) {
      const s = ws;
      ws = undefined;
      if (sendCancel && s.readyState === WebSocket.OPEN) {
        try {
          s.send(JSON.stringify({ t: 'cancel' }));
        } catch {
          // ignore
        }
      }
      try {
        s.close(1000);
      } catch {
        // ignore
      }
    }
    if (res.from === 'stopping') res.resolve(finalText);
  };

  let rejectAbort: ((err: Error) => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        rejectAbort = reject;
      })
    : undefined;
  abortPromise?.catch(() => {});

  const onAbort = () => {
    cleanupAll(true);
    rejectAbort?.(abortError());
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const raceAbort = <T>(p: Promise<T>): Promise<T> => (abortPromise ? Promise.race([p, abortPromise]) : p);

  let mediaPromise: Promise<MediaStream>;
  try {
    mediaPromise = getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  } catch (e) {
    signal?.removeEventListener('abort', onAbort);
    const name = e instanceof Error ? e.name : '';
    const code = name === 'NotAllowedError' || name === 'PermissionDeniedError' ? 'mic_denied' : 'mic_unavailable';
    throw new AiError(code, aiErrorText(new AiError(code, code)));
  }
  void mediaPromise.then(
    (s) => {
      if (signal?.aborted || lifecycle.phase === 'closed') stopStream(s);
      else stream = s;
    },
    () => {},
  );

  try {
    const resolved = await raceAbort(mediaPromise);
    if (signal?.aborted || lifecycle.phase === 'closed') {
      stopStream(resolved);
      signal?.removeEventListener('abort', onAbort);
      cleanupAll(true);
      releaseMic();
      throw abortError();
    }
    stream = resolved;
  } catch (e) {
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) {
      cleanupAll(true);
      releaseMic();
      throw abortError();
    }
    const name = e instanceof Error ? e.name : '';
    const code = name === 'NotAllowedError' || name === 'PermissionDeniedError' ? 'mic_denied' : 'mic_unavailable';
    throw new AiError(code, aiErrorText(new AiError(code, code)));
  }

  try {
    const AudioCtxCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioCtxCtor();
    await raceAbort(audioCtx.audioWorklet.addModule(workletUrl));
    if (signal?.aborted) throw abortError();
    if (audioCtx.state === 'suspended') await raceAbort(audioCtx.resume());
    if (signal?.aborted) throw abortError();

    ws = openSocket(SPEECH_WS_PATH);
    ws.binaryType = 'arraybuffer';

    const pendingFrames: ArrayBuffer[] = [];

    ws.onopen = () => {
      if (lifecycle.phase === 'closed' || !ws) return;
      for (const f of pendingFrames.splice(0)) {
        if (ws.readyState === WebSocket.OPEN) ws.send(f);
      }
    };

    ws.onmessage = (ev) => {
      if (lifecycle.phase === 'closed' || typeof ev.data !== 'string') return;
      let msg: { t?: unknown; text?: unknown; code?: unknown };
      try {
        msg = JSON.parse(ev.data) as { t?: unknown; text?: unknown; code?: unknown };
      } catch {
        return;
      }
      if (msg.t === 'segment' && typeof msg.text === 'string') {
        cb.onSegment?.(msg.text);
      } else if (msg.t === 'final') {
        const text = typeof msg.text === 'string' ? msg.text : '';
        cb.onFinal?.(text);
        cleanupAll(false, text);
      } else if (msg.t === 'error') {
        const code = typeof msg.code === 'string' ? msg.code : 'provider_error';
        cb.onError?.(aiErrorText(new AiError(code, code)), code);
        cleanupAll(false);
      }
    };

    ws.onerror = () => {
      if (lifecycle.phase === 'closed') return;
      cb.onError?.(aiErrorText(new AiError('provider_error', 'provider_error')), 'provider_error');
      cleanupAll(false);
    };

    ws.onclose = () => {
      if (lifecycle.phase === 'closed') return;
      if (lifecycle.phase === 'streaming') {
        cb.onError?.(aiErrorText(new AiError('cancelled', 'cancelled')), 'cancelled');
      }
      cleanupAll(false);
    };

    sourceNode = audioCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(audioCtx, 'ai-pcm-worklet', { numberOfInputs: 1, numberOfOutputs: 1 });
    workletNode.port.onmessage = (ev: MessageEvent<{ pcm?: ArrayBuffer; rms?: number }>) => {
      if (lifecycle.phase !== 'streaming') return;
      const d = ev.data;
      if (typeof d?.rms === 'number') cb.onLevel?.(d.rms);
      if (d?.pcm instanceof ArrayBuffer) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(d.pcm);
        } else if (pendingFrames.length < 32) {
          pendingFrames.push(d.pcm);
        }
      }
    };
    sourceNode.connect(workletNode);
    // Keep the worklet graph pulled on Safari/WebKit without outputting mic audio.
    if (typeof audioCtx.createGain === 'function' && audioCtx.destination) {
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      workletNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    }
  } catch (e) {
    cleanupAll(Boolean(signal?.aborted));
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  return {
    stop(): Promise<string> {
      if (lifecycle.phase === 'closed') return Promise.resolve('');
      if (lifecycle.phase === 'stopping') return lifecycle.promise;
      // Release microphone immediately so OS mic indicator turns off right away.
      releaseMic();
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        cleanupAll(false);
        return Promise.resolve('');
      }
      let resolveFinal!: (text: string) => void;
      const promise = new Promise<string>((resolve) => {
        resolveFinal = resolve;
      });
      const timer = setTimeout(() => cleanupAll(false), 10_000);
      const next = beginSpeechClientStop(lifecycle, { resolve: resolveFinal, promise, timer });
      if (!next.transitioned) {
        clearTimeout(timer);
        return next.state.phase === 'stopping' ? next.state.promise : Promise.resolve('');
      }
      lifecycle = next.state;
      const sendStop = () => {
        if (lifecycle.phase === 'stopping' && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ t: 'stop' }));
          } catch {
            cleanupAll(false);
          }
        }
      };
      if (ws.readyState === WebSocket.OPEN) {
        sendStop();
      } else {
        const prevOpen = ws.onopen;
        ws.onopen = (ev) => {
          prevOpen?.call(ws!, ev);
          sendStop();
        };
      }
      return promise;
    },
    cancel() {
      cleanupAll(true);
    },
  };
}
