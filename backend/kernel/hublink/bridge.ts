// Hublink L1 stream bridge for HTTP requests and WebSocket channels
// (PLAN.md §6.1, §6.2), carrying the same frame wire format as the desktop
// stdio bridge (`hosts/desktop/bridge.ts` + `hosts/desktop/mux.ts`):
//
//   - OPEN payload (UTF-8 JSON):
//       `{ t: 'request', head: RequestHead }`  (stream kind: request | upload | download)
//       `{ t: 'channel', head: ChannelHead }`  (stream kind: channel)
//   - DATA frames use `aux` to tag the subkind:
//       aux = 0 (JSON):  control object (ResponseHead, credit, end, error, abort, open, close, ack, oversize)
//       aux = 1 (TEXT):  UTF-8 text WebSocket message
//       aux = 2 (BYTES): raw Uint8Array WebSocket message
//       aux = 3 (CHUNK): raw Uint8Array HTTP body chunk (`{ t: 'chunk', data }`)
export {
  ABNORMAL,
  ACK_BYTES,
  AUX_BYTES,
  AUX_CHUNK,
  AUX_JSON,
  AUX_TEXT,
  INTERNAL,
  MAX_BODY_CHUNK,
  MAX_MESSAGE,
  TOO_BIG,
  WINDOW,
  parseChannelHead,
  parseRequestHead,
  type BridgeFrame,
  type ChannelControl,
  type ChannelHead,
  type HublinkChannelClient,
  type RequestHead,
  type ResponseHead,
  type StreamPort,
  type Upgrade,
} from './bridge/wire.ts';
export { HublinkStreamPort } from '#shared/proto/hublink/streamport.ts';
export { sendHublinkRequest, serveHublinkRequest } from './bridge/http.ts';
export { openHublinkChannel, serveHublinkChannel } from './bridge/channel.ts';
