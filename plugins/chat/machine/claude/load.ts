import type { Sdk } from '../../../../backend/machine/claudeTypes.ts';
import { ChatProtoError, Code } from '../../../../backend/shared/proto/chatproto/index.ts';

/** The SDK's module, as its types declare it. */
export type SdkModule = typeof Sdk;

/** Where the adapter gets the SDK. */
export interface SdkSource {
  /** The module; rejects with sdk_unavailable when the machine has none. */
  load(): Promise<SdkModule>;
}

/** The error of a chat the machine cannot run without the SDK. */
export const unavailable = (message: string): ChatProtoError =>
  new ChatProtoError({ code: Code.SdkUnavailable, message: `claude: ${message}` });
