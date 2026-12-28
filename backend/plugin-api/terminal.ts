export { attachViewer, recoveredViewers, type ViewerStream } from '../shared/host/viewer.ts';
export {
  type AttachParams,
  Conn,
  type CoreInfo,
  type Display,
  type Events,
  HCError,
  type Hello,
  type Notification,
  type Output,
  type Stream,
  type Subscribed,
  coreKindOf,
  isolatedRun,
  stripPath,
  validPathDir,
  withPath,
} from '../shared/proto/hc/index.ts';
export { FrameKind, decodeFrame, encodeFrame, resizeFrame } from '../../packages/hub-contract/src/terminal.ts';
