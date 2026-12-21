// The vault panel's setup guide: how to connect a coding agent's CLI on
// each machine.
import { useState } from 'react';
import { usePanelScope } from '@host/panelScope';
import { useStore } from '@host/windowState';
import { t } from '@host/i18n';
import { selectScope } from '@workspace/session-views/selectionScope';
import { setupSnippets } from './setup';
import { machineItems } from './shared';
import { CopyButton, Dropdown } from '@workspace/ui';

/** Per machine: how to add the vault's MCP server to a coding agent's CLI. */
export function SetupGuide() {
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const scope = usePanelScope('vault');
  const [m, setM] = useState('');
  const defaultId = scope.m && machines[scope.m] ? scope.m : order[0];
  const id = m && machines[m] ? m : defaultId;
  const info = id ? machines[id]?.info : undefined;
  const s = setupSnippets(info);
  const block = (title: string, text: string, kind: string) => (
    <div className="vault-snippet" data-snippet={kind}>
      <div className="vault-snippet-head">
        <span>{title}</span>
        <span className="spacer" />
        <CopyButton text={text} label={t('vault.copy')} />
      </div>
      <pre {...selectScope}>{text}</pre>
    </div>
  );
  return (
    <div className="vault-setup">
      {order.length > 1 && (
        <Dropdown
          aria-label={t('vault.setup.machine')}
          label={t('vault.setup.machine')}
          keepOrder
          items={machineItems(order, machines)}
          value={id}
          onChange={setM}
        />
      )}
      {block(t('vault.setup.claude'), s.claude, 'claude')}
      {block(t('vault.setup.codex'), s.codex, 'codex')}
      {block(t('vault.setup.json'), s.json, 'json')}
      <p className="vault-hint">{t('vault.setup.note')}</p>
      {id && machines[id]?.kind === 'local' && (
        <p className="vault-hint" data-note="local">
          {t('vault.localNote')}
        </p>
      )}
    </div>
  );
}
