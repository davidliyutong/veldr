// Unified stream bridge for HTTP requests and WebSocket channels across local
// desktop stdio mux, remote hublink sessions, Mobile PWA, and tests:
//
//   - OPEN payload (UTF-8 JSON):
//       `{ t: 'request', head: RequestHead }`  (stream kind: request | upload | download)
//       `{ t: 'channel', head: ChannelHead }`  (stream kind: channel)
//       `{ t: 'forward', m, port }`           (stream kind: forward, raw data)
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
  BULK_WINDOW,
  BridgeStreamError,
  CLOSE_WAIT_MS,
  INTERNAL,
  MAX_BODY_CHUNK,
  MAX_MESSAGE,
  TOO_BIG,
  WINDOW,
  asBytes,
  batchedElectronPort,
  electronPort,
  isPort,
  nodePort,
  openHublinkForward,
  parseChannelHead,
  parseRequestHead,
  pipePort,
  type BridgeFrame,
  type Channel,
  type ChannelClient,
  type ChannelControl,
  type ChannelHandlers,
  type ChannelHead,
  type ChannelOpen,
  type ElectronPort,
  type HublinkChannelClient,
  type NodePort,
  type Port,
  type RawPort,
  type RequestHead,
  type ResponseHead,
  type StreamOpener,
  type StreamPort,
  type Upgrade,
} from './bridge/wire';
export { bytesStream } from './bridge/flow';
export { classifyHttpStreamKind, type HttpStreamKind } from './lanes';
export { HublinkStreamPort } from './streamport';
export { bridgeRequest, sendHublinkRequest, serveHublinkRequest, type BridgeRequestOptions } from './bridge/http';
export { channelClient, openHublinkChannel, openHublinkChannelPort, refuseChannel, serveHublinkChannel } from './bridge/channel';
