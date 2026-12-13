// The vault's approval prompts, on every page: an MCP server on a machine
// not allowed to read a variable asks, and the first answer of any page
// wins; the others close the prompt when the hub says it is resolved. No
// answer within the hub's timeout is a denial. Allowing passes the gate:
// a page without a session proves it is the user, by an authenticator
// (biometrics: the app's prompt, a WebAuthn credential) when it has one,
// else with the passphrase, asked in the prompt itself; where the vault
// verifies every Allow a session is not enough either; denying needs
// nothing. They are request cards of the kit (RequestCard) in the window's
// notification area, above its toasts, with Agent Collaboration's.
import { useEffect, useState } from 'react';
import { Cpu, KeyRound, Terminal } from 'lucide-react';
import { actions } from '../../actions';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { t } from '../../i18n';
import { RequestCard as Request, RequestStack, Tooltip } from '../../ui';
import {
  answerRequest,
  dropRequest,
  errorText,
  loadRequests,
  openSession,
  processText,
  reloadVault,
  useVault,
  type Answer,
  VaultError,
  type VaultRequest,
} from './api';
import { prove, ways } from './proof';
import { useWayName } from './useWay';
import './vault.css';

/** The prompts (a status bar item of the plugin, drawn over the page). It
 * also loads the requests, and the vault, again whenever the page's
 * connection to the hub comes back (after a restart of the hub its
 * requests and sessions are gone and the vault is locked). */
export function VaultApprovals() {
  const requests = useVault((s) => s.requests);
  const connected = useStore((s) => s.connected);
  useEffect(() => void loadRequests(), []);
  useEffect(() => {
    if (connected) reloadVault();
  }, [connected]);
  const list = Object.values(requests).sort((a, b) => a.created.localeCompare(b.created));
  if (!list.length) return null;
  return (
    <RequestStack label={t('vault.requests')} data-requests="vault">
      {list.map((r) => (
        <RequestCard key={r.id} req={r} />
      ))}
    </RequestStack>
  );
}

export function requestText(r: VaultRequest): string {
  const machine = useStore.getState().machines[r.m]?.label ?? r.m;
  return t(r.tool === 'env' ? 'vault.request.env' : 'vault.request.get', {
    client: r.client || t('vault.request.unknownClient'),
    machine,
    names: r.names.join(', '),
  });
}

/** A request's card: who asks for which variables, from where; its answers
 * Deny, Allow Always and Allow Once, proved by the passphrase or an
 * authenticator; no answer within the hub's time is a denial. */
export function RequestCard({ req }: { req: VaultRequest }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const session = useVault((s) => s.session);
  const guard = useVault((s) => s.guard);
  const verify = !!guard?.verifyEachAllow;
  // A session alone allows, unless every Allow is verified.
  const oneClick = session && !verify;
  const w = ways(guard);
  const [usePass, setUsePass] = useState(false);
  const byProof = !oneClick && (w.desktop || w.webauthn) && !usePass;
  const needPass = !oneClick && !byProof;
  const wayName = useWayName(w);
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const answer = async (a: Answer) => {
    setErr('');
    setBusy(true);
    try {
      if (a === 'deny' || oneClick) {
        await answerRequest(req.id, a);
      } else if (byProof) {
        const proof = await prove({ for: 'answer', request: req.id, answer: a });
        if (!proof) return setErr(t('vault.proof.cancelled'));
        await answerRequest(req.id, a, { proof });
      } else {
        // A page without a session opens one with the passphrase; only then
        // does the hub say whether every Allow is verified, where the
        // passphrase comes with the answer too.
        if (!session) await openSession(pass);
        const ruled = !!useVault.getState().guard?.verifyEachAllow;
        await answerRequest(req.id, a, ruled ? { passphrase: pass } : undefined);
      }
    } catch (e) {
      // The request is gone (answered elsewhere or expired).
      if (e instanceof VaultError && e.code === 'not_found') dropRequest(req.id);
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const shown = useTerms((st) => {
    const layout = req.terminal ? st.machines[req.m]?.layout : undefined;
    return !!layout && !!L.locate(layout, req.terminal!);
  });
  // Allowing waits for the passphrase where it is asked.
  const unproved = needPass && !pass;
  return (
    <Request
      icon={KeyRound}
      title={t('vault.request.title')}
      deadline={Date.parse(req.expires)}
      source={
        <>
          {(req.terminal || req.cwd) && (
            <div className="vault-request-meta">
              <Terminal />
              {req.terminal && <span>{t('vault.request.terminal', { terminal: req.terminal })}</span>}
              {req.cwd && <span className="ellipsis">{req.cwd}</span>}
              {/* The terminal that asked, when a pane of this page shows it. */}
              {req.terminal && shown && (
                <button type="button" className="link" data-show-terminal="" onClick={() => actions.focusPane(req.m, req.terminal!)}>
                  {t('vault.request.showTerminal')}
                </button>
              )}
            </div>
          )}
          {(req.process ?? []).length > 0 && (
            <Tooltip content={t('vault.log.process')}>
              <div className="vault-request-meta" data-meta="process">
                <Cpu />
                <span className="ellipsis">{processText(req.process)}</span>
              </div>
            </Tooltip>
          )}
        </>
      }
      field={
        <>
          {byProof && (
            <div className="vault-request-proof" data-proof="">
              <button type="button" className="sm ghost" data-action="use-passphrase" onClick={() => setUsePass(true)}>
                {t('vault.request.usePassphrase')}
              </button>
            </div>
          )}
          {needPass && (
            <input
              className="input"
              type="password"
              autoComplete="off"
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              data-form-type="other"
              placeholder={t('vault.request.passphrase')}
              aria-label={t('vault.request.passphrase')}
              value={pass}
              onChange={(e) => setPass(e.target.value)}
            />
          )}
          {needPass && (w.desktop || w.webauthn) && (
            <div className="vault-request-proof">
              <button type="button" className="sm ghost" data-action="use-proof" onClick={() => setUsePass(false)}>
                {t('vault.request.useProof', { way: wayName })}
              </button>
            </div>
          )}
        </>
      }
      deny={{ label: t('vault.deny'), onPress: () => void answer('deny'), 'data-answer': 'deny' }}
      more={[{ label: t('vault.allowAlways'), onPress: () => void answer('always'), disabled: unproved, 'data-answer': 'always' }]}
      allow={{ label: t('vault.allowOnce'), onPress: () => void answer('once'), disabled: unproved, 'data-answer': 'once' }}
      noAnswer={viewOnly ? t('vault.viewOnly') : undefined}
      busy={busy}
      error={err}
      history={{ key: `vault:${req.id}`, text: requestText(req) }}
      data-request={req.id}
    >
      <span>{requestText(req)}</span>
      <span className="ui-flow vault-request-names">
        {req.names.map((n) => (
          <code key={n}>{n}</code>
        ))}
      </span>
    </Request>
  );
}
