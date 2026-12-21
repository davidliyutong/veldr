import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { LiveRequestType } from '../shared/contract.ts';
import { ERROR_CODES, WS_EVENTS, openBoard, unavailable } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  errorCodes: ERROR_CODES,
  wsEvents: WS_EVENTS,
  rejections: {
    [LiveRequestType.Open]: {
      request: openBoard,
      channel: 'plugin',
      fields: ['board'],
      type: 'unavailable',
      response: unavailable,
    },
  },
});
