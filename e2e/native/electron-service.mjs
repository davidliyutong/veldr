import { workspaceReport } from '../../backend/kernel/hublink/socket-client.ts';
import { checkForward } from './forward.ts';
import { smokeDesktop } from '../../backend/scripts/desktop-smoke.ts';
import { batchedElectronPort, pipePort } from '../../backend/shared/proto/hublink/bridge.ts';
import { check } from './bridge.ts';
import { waitForLocal } from './workspace.ts';

export { workspaceReport, checkForward };
export async function localProbe(core, windowProbe) {
  await smokeDesktop(
    core,
    undefined,
    async (local, http, signal, connect, service) => {
      await check(local, http, signal, connect, service);
      await waitForLocal(http, signal);
      await windowProbe(
        'stdio',
        local,
        signal,
        service.report,
        {
          request(req) {
            const u = new URL(req.url);
            const headers = Array.from(req.headers).filter(([name]) => !['host', 'origin'].includes(name));
            return http(req.method, u.pathname + u.search, req.body ?? undefined, headers, req.signal);
          },
          connectChannel(_, end) {
            pipePort(batchedElectronPort(end), connect('/api/v1/term', {}));
          },
        },
        false,
      );
    },
    (port) => port,
  );
}
