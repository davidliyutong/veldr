import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, monitorProtocol } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  machineProtocol: monitorProtocol,
  errorCodes: ERROR_CODES,
});
