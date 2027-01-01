import { chatMachine } from './index.ts';
import bundle from './chat-host.bin?gzip';

export function createPlugin() {
  return chatMachine({ bundle: { digest: bundle.digest, gz: async () => Buffer.from(bundle.gz, 'base64') } });
}
