// The coding agent's preview over a terminal's page (terminal/preview.ts):
// the web UI's curtain (web/src/components/terminalPreview/TerminalPreviewCurtain.tsx)
// laid over the terminal, its transcript read and its session chosen over
// the phone's operations: agents.tail (a long poll of its own, ended when
// the curtain goes or the page hides), agents.candidates and agents.choose
// (whose outcome, unknown when the session ends first, is never sent again
// by itself: ops/client.ts). A chunk of its own, loaded with the first
// terminal that has a preview, with the conversation view.
import { setTerminalPreviewHost } from '../../../web/src/components/terminalPreview/host.ts';
import type { CandidatesAnswer } from '../../../web/src/components/terminalPreview/sessionChoice.ts';
import { TerminalPreviewCurtain } from '../../../web/src/components/terminalPreview/TerminalPreviewCurtain.tsx';
import type { TailResponse } from '../../../web/src/components/terminalPreview/transcript.ts';
import { ApiError } from '../../../web/src/lib/api.ts';
import { t } from '../i18n/index.ts';
import { MobileActionUncertainError, type MobileOpsClient, type MobileWireReply } from '../ops/index.ts';
import '../terminal/preview.ts';
import { errorText } from './errorText.ts';
import './preview.css';

/** The operations of the page shown. */
let current: MobileOpsClient | null = null;

/** What an operation answered: its result, else a failure the preview says
 * (the Hub's code as the web UI's ApiError, else the phone's words). */
async function result<T>(call: (ops: MobileOpsClient) => { readonly promise: Promise<MobileWireReply> }): Promise<T> {
  if (!current) throw new Error(errorText('not_connected'));
  let reply: MobileWireReply;
  try {
    reply = await call(current).promise;
  } catch (err) {
    if (err instanceof MobileActionUncertainError) throw new Error(t('preview.failed'));
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new Error(errorText(err));
  }
  if (!reply.ok) throw new ApiError(reply.error ?? 'unexpected');
  return reply.result as T;
}

setTerminalPreviewHost({
  tail: (m, s, wait, signal) =>
    result<TailResponse>((ops) =>
      ops.call('agents.tail', { machineId: m, s, ...(wait > 0 ? { wait } : {}) }, signal ? { signal } : undefined),
    ),
  candidates: (m, terminal, signal) =>
    result<CandidatesAnswer>((ops) => ops.call('agents.candidates', { machineId: m, terminal }, signal ? { signal } : undefined)),
  choose: (m, terminal, session) =>
    result<{ ok: boolean; code?: string }>((ops) => ops.call('agents.choose', { machineId: m, terminal, session })),
});

export interface PreviewCurtainProps {
  readonly ops: MobileOpsClient;
  readonly machineId: string;
  readonly terminal: string;
}

/** The curtain over the terminal of the page shown. */
export function PreviewCurtain({ ops, machineId, terminal }: PreviewCurtainProps) {
  current = ops;
  return <TerminalPreviewCurtain m={machineId} terminal={terminal} focused shown />;
}
