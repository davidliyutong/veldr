import { useEffect, useRef, useState } from 'react';
import { closeDialog, useMachineDialog } from './dialogState';
import { useStore } from '@host/windowState';
import { currentAppearance } from '@host/appearance';
import { getPrefs } from '@host/preferences';
import { TermPane, type TermLink } from '@workspace/terminal/vt/pane';
import type { AttachOptions, StreamHandler } from '@workspace/terminal/connection';
import { t } from '@host/i18n';
import { openChannel } from '@host/channel';
import { Dialog } from '@workspace/ui/Dialog';
import { SshPrompt } from './SshPrompt';

/** A PTY on the hub host behind a WebSocket, as a terminal's stream: the
 * output in messages, input sent as it is. The PTY gets its size when it
 * starts. */
export class PtyLink implements TermLink {
  readonly connected = true;
  private ws?: WebSocket;

  /** path gives the channel's path (with its query) for the PTY's size. */
  constructor(private readonly path: (cols: number, rows: number) => string) {}

  attach(o: AttachOptions, handler: StreamHandler): Promise<number> {
    const ws = openChannel(this.path(o.cols, o.rows));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const enc = new TextEncoder();
    ws.onmessage = (e) => handler.output(typeof e.data === 'string' ? enc.encode(e.data) : new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = () => handler.closed('exited');
    return Promise.resolve(1);
  }

  write(_s: number, data: Uint8Array) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array(data));
  }

  ack() {}
  resize() {}
  focus() {}

  detach() {
    this.ws?.close();
  }
}

// The machine owns the prompt, input and terminal fallback. Replacing the
// target always mounts a fresh prompt, even while the dialog remains open.
export function AuthDialog() {
  const dialog = useMachineDialog();
  return dialog.kind === 'login' ? <SignIn key={dialog.id} m={dialog.machine} close={() => closeDialog(dialog)} /> : null;
}

function SignIn({ m, close }: { m: string; close(): void }) {
  const machine = useStore((s) => s.machines[m]);
  const [terminal, setTerminal] = useState(false);
  if (!machine) return null;
  if (!terminal) return <SshPrompt m={m} label={machine.label} onTerminal={() => setTerminal(true)} onClose={close} />;
  return <AuthTerminal m={m} label={machine.label} onClose={close} />;
}

/** Interactive ssh authentication for a machine, run in a PTY on the hub
 * host, in the kit's dialog. Tab is the terminal's (a shell completes with
 * it), not the dialog's way round its controls; Escape and the close
 * button leave it. */
function AuthTerminal({ m, label, onClose }: { m: string; label: string; onClose(): void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    if (!hostRef.current) return;
    setEnded(false);
    const link = new PtyLink((cols, rows) => `/api/m/${encodeURIComponent(m)}/auth?cols=${cols}&rows=${rows}`);
    const pane = new TermPane(
      hostRef.current,
      canvasRef.current!,
      inputRef.current!,
      {
        m,
        address: '',
        connection: link,
        onConnection: () => () => {},
        appKey: () => false,
        activate: () => {},
        linkContext: () => ({ m }),
        mathHover: () => false,
        copyOnSelect: () => getPrefs().copyOnSelect,
        scrollback: () => 1000,
        setTitle: () => {},
        onFind: () => {},
        // The hub connects the machine again when the terminal ends.
        onClosed: () => setEnded(true),
        onBell: () => {},
        standalone: true,
      },
      currentAppearance(),
    );
    pane.focus();
    return () => pane.dispose();
  }, [m]);

  return (
    <Dialog title={t('auth.title', { machine: label })} onCancel={onClose} className="auth-dialog">
      <div className="muted small pad">{ended ? t('auth.ended') : t('auth.hint')}</div>
      <div
        className="auth-term term-host"
        ref={hostRef}
        onKeyDown={(e) => {
          if (e.key === 'Tab') e.stopPropagation();
        }}
      >
        <canvas ref={canvasRef} className="term-canvas" />
        <textarea
          ref={inputRef}
          className="term-input"
          aria-label={t('surface.input')}
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
    </Dialog>
  );
}
