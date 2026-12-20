import type { Readable, Writable } from 'node:stream';
import type { BinaryPort } from '../../../packages/services/src/rpc.ts';

/** Only the two ends inherited at spawn can reach this transport. */
export function pipePort(input: Readable, output: Writable): BinaryPort {
  return {
    listen(receive, closed) {
      input.on('data', receive);
      input.once('end', closed);
      input.once('close', closed);
      input.on('error', closed);
      output.on('error', closed);
      output.once('close', closed);
    },
    send(data) {
      output.write(data);
    },
    close() {
      input.destroy();
      output.end();
    },
  };
}
