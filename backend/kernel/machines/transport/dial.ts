import { ServiceMachine, type DialOptions } from '#shared/host/machine-network.ts';
import { network } from '#shared/host/network.ts';
import { startDial } from '#shared/native/dial.ts';
import { NativeYamuxMux } from '#shared/proto/yamux.ts';

/** The packaged service owns the pipes. Source runs attach them in-process. */
export function dialMachine(options: DialOptions) {
  if (network) {
    const transport = new ServiceMachine(network, options);
    return { process: transport, mux: transport };
  }
  const process = startDial(options);
  try {
    return { process, mux: new NativeYamuxMux(process, true) };
  } catch (error) {
    process.close();
    throw error;
  }
}
