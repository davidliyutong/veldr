/** WebSocket path for live microphone speech transcription on the hub. */
export const SPEECH_WS_PATH = '/api/ui/p/ai/speech/ws';

/** On-device voice dictation transport: speech always delegates to the local
 * built-in hub (even when a window is attached to a remote backend). */
export interface SpeechPort {
  /** Whether this host can open a speech transcription streaming channel. */
  readonly available: boolean;
  /** Where transcription runs: the local built-in hub. */
  readonly target: 'local-hub';
  /** Opens a streaming WebSocket / MessagePort channel for speech transcription. */
  openSocket(path?: string): WebSocket;
}
