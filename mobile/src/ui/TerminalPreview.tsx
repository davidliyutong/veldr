// The coding agent's preview over a terminal's page (terminal/preview.ts):
// the web UI's curtain (packages/session-views/src/terminalPreview/TerminalPreviewCurtain.tsx)
// laid over the terminal, its transcript read and its session chosen over
// the phone's operations: agents.tail (a long poll of its own, ended when
// the curtain goes or the page hides), agents.candidates and agents.choose
// (whose outcome, unknown when the session ends first, is never sent again
// by itself: ops/client.ts). A chunk of its own, loaded with the first
// terminal that has a preview, with the conversation view.
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { clientScopeSignal } from '@workspace/client-core/clientScope';
import { useMobileStore } from '../state/mobileStore.ts';
import type { PreviewRoutes } from '@workspace/session-views/terminalPreview/host';
import type { CandidatesAnswer } from '@workspace/session-views/terminalPreview/sessionChoice';
import { TerminalPreviewCurtain } from '@workspace/session-views/terminalPreview/TerminalPreviewCurtain';
import type { TailResponse } from '@workspace/session-views/terminalPreview/transcript';
import { ApiError } from '@workspace/client-core/apiError';
import { t } from '../i18n/index.ts';
import { MobileActionUncertainError, type MobileOpsClient, type MobileWireReply } from '../ops/index.ts';
import '../terminal/preview.ts';
import { errorText } from './errorText.ts';
import './preview.css';

function previewRoutes(current: MobileOpsClient, visit: AbortSignal): PreviewRoutes {
  /** What an operation answered: its result, else a failure the preview says
   * (the Hub's code as the web UI's ApiError, else the phone's words). */
  async function result<T>(call: (ops: MobileOpsClient) => { readonly promise: Promise<MobileWireReply> }): Promise<T> {
    let reply: MobileWireReply;
    try {
      if (visit.aborted) throw new DOMException('aborted', 'AbortError');
      reply = await call(current).promise;
      if (visit.aborted) throw new DOMException('aborted', 'AbortError');
    } catch (err) {
      if (err instanceof MobileActionUncertainError) throw new Error(t('preview.failed'));
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new Error(errorText(err));
    }
    if (!reply.ok) throw new ApiError(reply.error ?? 'unexpected');
    return reply.result as T;
  }

  return {
    tail: (m, s, wait, signal) =>
      result<TailResponse>((ops) =>
        ops.call(
          'agents.tail',
          { machineId: m, s, ...(wait > 0 ? { wait } : {}) },
          { signal: signal ? AbortSignal.any([visit, signal]) : visit },
        ),
      ),
    candidates: (m, terminal, signal) =>
      result<CandidatesAnswer>((ops) =>
        ops.call('agents.candidates', { machineId: m, terminal }, { signal: signal ? AbortSignal.any([visit, signal]) : visit }),
      ),
    choose: (m, terminal, session, generation) =>
      result<{ ok: boolean; code?: string }>((ops) =>
        ops.call('agents.choose', { machineId: m, terminal, session, generation }, { signal: visit }),
      ),
  };
}

export interface PreviewCurtainProps {
  readonly ops: MobileOpsClient;
  readonly machineId: string;
  readonly terminal: string;
}

/** The curtain over the terminal of the page shown. */
export function PreviewCurtain({ ops, machineId, terminal }: PreviewCurtainProps) {
  const visit = useMobileStore(() => clientScopeSignal());
  const subscribe = useCallback((changed: () => void) => ops.onConnection(changed), [ops]);
  const connection = useSyncExternalStore(subscribe, () => ops.lastConnectionId);
  const bound = useMemo(() => previewRoutes(ops, visit), [ops, visit]);
  // The transcript resumes from its cursor. A picker has to obtain a
  // fresh list before a choice can go over the replacement connection.
  const routes = useMemo<PreviewRoutes>(
    () => ({
      tail: bound.tail,
      candidates: (...args) => {
        if (connection !== ops.connectionId) return Promise.reject(new Error(errorText('not_connected')));
        return bound.candidates(...args);
      },
      choose: (...args) => {
        if (connection !== ops.connectionId) return Promise.reject(new Error(errorText('not_connected')));
        return bound.choose(...args);
      },
    }),
    [bound, connection, ops],
  );
  return <TerminalPreviewCurtain key={ops.pageId} routes={routes} m={machineId} terminal={terminal} focused shown />;
}
