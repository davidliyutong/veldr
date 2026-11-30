/** WebSocket path for live microphone speech transcription on the hub. */
export const SPEECH_WS_PATH = '/api/p/ai/speech/ws';

/** On-device voice dictation transport. On desktop, speech always delegates to
 * the local built-in hub (even when a window is attached to a remote backend);
 * in browsers it opens a WebSocket to the connected hub. */
export interface SpeechPort {
  /** Whether this host can open a speech transcription streaming channel. */
  readonly available: boolean;
  /** Where transcription runs: the local built-in hub on desktop, or the connected hub in browsers. */
  readonly target: 'local-hub' | 'connected-hub';
  /** Opens a streaming WebSocket / MessagePort channel for speech transcription. */
  openSocket(path?: string): WebSocket;
}
