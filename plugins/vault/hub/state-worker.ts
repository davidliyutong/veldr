import { stateLog } from '../../../backend/plugin-api/worker.ts';
import { AccessLog, type AccessLogOptions } from './accesslog.ts';

/** What the worker thread of the access log starts with. */
export interface AccessLogWorkerData {
  kind: 'vault';
  options: Omit<AccessLogOptions, 'logger'>;
}

export function operations({ options }: AccessLogWorkerData) {
  const log = new AccessLog({ ...options, logger: stateLog });
  return {
    add: (_signal: AbortSignal, ...args: Parameters<AccessLog['add']>) => log.add(...args),
    list: (_signal: AbortSignal) => log.list(),
    close: (_signal: AbortSignal) => log.close(),
    dispose: () => log.close(),
  };
}
