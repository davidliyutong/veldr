import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, statisticsProtocol } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  machineProtocol: statisticsProtocol,
  errorCodes: ERROR_CODES,
});
