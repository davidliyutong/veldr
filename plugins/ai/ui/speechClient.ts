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
  onReady?: (backend: string) => void;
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

export async function startSpeechSession(cb: SpeechClientCallbacks, deps: SpeechClientDeps = {}): Promise<SpeechSession> {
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
  let closed = false;
  let stopping = false;
  let resolveFinal: ((text: string) => void) | undefined;
  let finalTimeout: ReturnType<typeof setTimeout> | undefined;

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
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      stream = undefined;
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = undefined;
      void ctx.close().catch(() => {});
    }
  };

  const cleanupAll = (sendCancel: boolean) => {
    if (closed) return;
    closed = true;
    clearTimeout(finalTimeout);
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
    if (resolveFinal) {
      const r = resolveFinal;
      resolveFinal = undefined;
      r('');
    }
  };

  try {
    stream = await getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  } catch (e) {
    const name = e instanceof Error ? e.name : '';
    const code = name === 'NotAllowedError' || name === 'PermissionDeniedError' ? 'mic_denied' : 'mic_unavailable';
    throw new AiError(code, aiErrorText(new AiError(code, code)));
  }

  try {
    const AudioCtxCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioCtxCtor();
    await audioCtx.audioWorklet.addModule(workletUrl);
    if (audioCtx.state === 'suspended') await audioCtx.resume();

    ws = openSocket(SPEECH_WS_PATH);
    ws.binaryType = 'arraybuffer';

    const pendingFrames: ArrayBuffer[] = [];

    ws.onopen = () => {
      if (closed || !ws) return;
      for (const f of pendingFrames.splice(0)) {
        if (ws.readyState === WebSocket.OPEN) ws.send(f);
      }
    };

    ws.onmessage = (ev) => {
      if (closed || typeof ev.data !== 'string') return;
      let msg: { t?: unknown; text?: unknown; code?: unknown; backend?: unknown };
      try {
        msg = JSON.parse(ev.data) as { t?: unknown; text?: unknown; code?: unknown; backend?: unknown };
      } catch {
        return;
      }
      if (msg.t === 'ready') {
        cb.onReady?.(typeof msg.backend === 'string' ? msg.backend : 'cpu');
      } else if (msg.t === 'segment' && typeof msg.text === 'string') {
        cb.onSegment?.(msg.text);
      } else if (msg.t === 'final') {
        const text = typeof msg.text === 'string' ? msg.text : '';
        cb.onFinal?.(text);
        if (resolveFinal) {
          const r = resolveFinal;
          resolveFinal = undefined;
          r(text);
        }
        cleanupAll(false);
      } else if (msg.t === 'error') {
        const code = typeof msg.code === 'string' ? msg.code : 'provider_error';
        cb.onError?.(aiErrorText(new AiError(code, code)), code);
        cleanupAll(false);
      }
    };

    ws.onerror = () => {
      if (closed) return;
      cb.onError?.(aiErrorText(new AiError('provider_error', 'provider_error')), 'provider_error');
      cleanupAll(false);
    };

    ws.onclose = () => {
      if (closed) return;
      if (!stopping) {
        cb.onError?.(aiErrorText(new AiError('cancelled', 'cancelled')), 'cancelled');
      }
      cleanupAll(false);
    };

    sourceNode = audioCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(audioCtx, 'ai-pcm-worklet', { numberOfInputs: 1, numberOfOutputs: 1 });
    workletNode.port.onmessage = (ev: MessageEvent<{ pcm?: ArrayBuffer; rms?: number }>) => {
      if (closed || stopping) return;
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
    cleanupAll(false);
    throw e;
  }

  return {
    stop(): Promise<string> {
      if (closed) return Promise.resolve('');
      stopping = true;
      // Release microphone immediately so OS mic indicator turns off right away.
      releaseMic();
      return new Promise<string>((resolve) => {
        if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          cleanupAll(false);
          return resolve('');
        }
        resolveFinal = resolve;
        finalTimeout = setTimeout(() => cleanupAll(false), 10_000);
        const sendStop = () => {
          if (ws && ws.readyState === WebSocket.OPEN) {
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
      });
    },
    cancel() {
      cleanupAll(true);
    },
  };
}
