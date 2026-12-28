import { connect } from 'node:net';
import { Fail } from '#shared/lib/fail.ts';
import { Conn } from '#shared/proto/hc/index.ts';

const DIAL_MS = 5000;

export const noTerminalCore = (why: string) => new Fail('no_terminal_core', 503, `the terminal core is not running: ${why}`);

/** Connects to the terminal core on sock. */
export async function dialHC(sock: string, signal?: AbortSignal): Promise<Conn> {
  return (await dialWithHello(sock, signal)).conn;
}

export async function dialWithHello(sock: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(DIAL_MS);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const c = connect(sock);
  c.on('error', () => {});
  try {
    await new Promise<void>((res, rej) => {
      c.once('connect', res);
      c.once('error', rej);
      sig.addEventListener('abort', () => rej(new Error('timeout')), { once: true });
    });
    return await Conn.dial(c, sig);
  } catch (e) {
    c.destroy();
    throw noTerminalCore((e as Error).message);
  }
}
