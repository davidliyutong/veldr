// One desktop channel over the production control decoder. No mock
// message limit: the original boundary remains 8 MiB including the header.
import assert from 'node:assert/strict';
import { bindNetwork, network, type Supervisor } from '#shared/host/network.ts';
import { RpcPeer } from '../../../../packages/services/src/rpc.ts';
import { pipePort } from '../../common/extension-pipe.ts';

const received = Promise.withResolvers<void>();
const peer: Supervisor = new RpcPeer(pipePort(process.stdin, process.stdout), {
  network: (e, ctx) => network!.receive(e, ctx.bytes),
});
bindNetwork(peer);
const payloads = [Buffer.alloc(8 << 20, 0x7b), Buffer.alloc((9 << 20) + 27, 0xc5)];
for (const data of payloads) {
  data[0] = 1;
  data[data.length - 1] = 255;
}
const sent = Promise.withResolvers<void>();
let count = 0;
network!.desktop(64 << 20, {
  onStream(stream) {
    stream.onCancel(() => received.reject(Error('unexpected cancellation')));
    stream.onMessage((data, aux) => {
      assert.equal(aux, 2);
      assert.ok(payloads[count++].equals(data));
    });
    stream.onEnd(() => received.resolve());
    void (async () => {
      for (const payload of payloads) await stream.send(payload, { aux: 2, fin: payload === payloads.at(-1) });
    })().then(sent.resolve, sent.reject);
  },
});
try {
  await Promise.all([sent.promise, received.promise]);
  assert.equal(count, payloads.length);
} finally {
  peer.close();
}
