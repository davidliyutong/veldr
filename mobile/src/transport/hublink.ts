// The phone's hublink session (PLAN.md §8.4): the same session layer as the
// desktop's. After the Noise IK handshake (`./noiseIk.ts`) the encrypted
// lanes carry hublink's L1 frames, multiplexed by the very module the Hub
// and the desktop run (`backend/shared/proto/hublink/mux.ts`); requests and
// channels on its streams are the bridge's (`./bridge.ts`), which the Hub
// serves with its routes and guards (`backend/kernel/hublink`), the device
// class `mobile` limiting them to the mobile operation set.

import { ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME } from '../../../backend/shared/proto/hublink/frame.ts';
import { Multiplexer } from '../../../backend/shared/proto/hublink/mux.ts';
import { openMobileNoiseSession, type MobileNoiseSession, type OpenMobileNoiseSessionOptions } from './noiseIk.ts';
import { isSinglePipe, type Transport } from './transport.ts';

export interface MobileHublinkSession {
  readonly noise: MobileNoiseSession;
  /** The L1 multiplexer: streams for requests and channels. */
  readonly mux: Multiplexer;
  readonly transportKind: Transport['kind'];
  /** Whether the session has ended (transport loss, Hub GOAWAY or close()). */
  readonly closed: boolean;
  onClose(fn: (reason: string) => void): void;
  close(reason?: string): void;
}

/** Opens a Noise IK session over l0 and starts hublink's L1 multiplexer on
 * it as the initiator, as `openClientSession` of the desktop does. */
export async function openMobileHublinkSession(l0: Transport, opts: OpenMobileNoiseSessionOptions): Promise<MobileHublinkSession> {
  const noise = await openMobileNoiseSession(l0, opts);
  const listeners = new Set<(reason: string) => void>();
  let closedReason: string | null = null;
  const finish = (reason: string) => {
    if (closedReason !== null) return;
    closedReason = reason;
    const list = [...listeners];
    listeners.clear();
    for (const fn of list) fn(reason);
  };
  // The mux takes the lanes' receivers over from the Noise wrapper's
  // pre-delivery queue, so frames the Hub sent right after its handshake
  // reply are not lost.
  const mux = new Multiplexer(noise.transport, {
    role: 'initiator',
    singlePipe: isSinglePipe(l0),
    maxFrameBytes: Math.min(MAX_WIRE_FRAME, l0.maxMessage) - ENCRYPTED_OVERHEAD,
    onClose: finish,
  });
  noise.transport.onClose(finish);
  return {
    noise,
    mux,
    transportKind: l0.kind,
    get closed() {
      return closedReason !== null;
    },
    onClose(fn) {
      if (closedReason !== null) {
        const reason = closedReason;
        queueMicrotask(() => fn(reason));
        return;
      }
      listeners.add(fn);
    },
    close(reason = 'closed') {
      mux.close(reason);
      noise.close(reason);
      finish(reason);
    },
  };
}
