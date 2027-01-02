// The Port Forwards panel's last group: the hosts pages reach through a node
// instead of from this computer. They apply to every pane and Web App of this
// computer, whichever hub its window shows, so another hub's are listed too.
import { useEffect, useMemo, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Dropdown, IconButton, InlineForm, List, RowContent, StatusBadge, Switch, type DropdownItem } from '@workspace/ui';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import {
  canProxy,
  enableProxyRule,
  proxyNode,
  proxyPattern,
  removeProxyRule,
  sayFailed,
  setProxyRule,
  useProxyRules,
  type ProxyRule,
} from './proxyRules';

export function ProxyRules({ m }: { m?: string }) {
  const { ok, rules } = useProxyRules();
  // Labels and states of the nodes.
  useStore((s) => s.machines);
  /** The pattern being edited, or '' for a new rule. */
  const [editing, setEditing] = useState<string>();
  useEffect(() => {
    if (editing && !rules.some((r) => r.pattern === editing)) setEditing(undefined);
  }, [editing, rules]);
  if (!ok) return null;

  const edit = (rule?: ProxyRule) => <RuleForm key={rule?.pattern ?? ''} rule={rule} m={m} onDone={() => setEditing(undefined)} />;
  return (
    <section className="proxy-rules" aria-label={t('browser.proxy.title')} data-testid="proxy-rules">
      <div className="proxy-rules-head">
        <span className="ports-group-title ellipsis">{t('browser.proxy.title')}</span>
        {rules.length > 0 && <span className="ports-group-count">{rules.length}</span>}
        <IconButton icon={Plus} label={t('browser.proxy.add')} onPress={() => setEditing('')} data-action="add-proxy-rule" />
      </div>
      {editing === '' && edit()}
      {rules.length === 0 && editing !== '' && <span className="ports-note">{t('browser.proxy.none')}</span>}
      {rules.length > 0 && (
        <List<ProxyRule>
          className="proxy-rules-list"
          label={t('browser.proxy.title')}
          items={[...rules]}
          getKey={(r) => r.pattern}
          textValue={(r) => r.pattern}
          rowMenu={({ items }) => {
            const r = items[0]!;
            return [
              ...(proxyNode(r).here ? [{ label: t('browser.proxy.edit'), icon: <Pencil />, run: () => setEditing(r.pattern) }] : []),
              { label: t('browser.proxy.remove'), icon: <Trash2 />, run: () => void removeProxyRule(r.pattern).catch(sayFailed) },
            ];
          }}
          renderRow={(r) => (editing === r.pattern ? edit(r) : <RuleRow rule={r} />)}
          rowActions={(r) =>
            editing !== r.pattern && (
              <Switch
                checked={r.enabled}
                aria-label={t('browser.proxy.enable', { host: r.pattern })}
                onChange={(on) => void enableProxyRule(r.pattern, on).catch(sayFailed)}
              />
            )
          }
        />
      )}
    </section>
  );
}

function RuleRow({ rule }: { rule: ProxyRule }) {
  const node = proxyNode(rule);
  return (
    <span className="proxy-rule" data-proxy-rule={rule.pattern}>
      <RowContent
        title={rule.pattern}
        meta={node.here ? t('browser.proxy.via', { machine: node.label }) : t('browser.proxy.viaOther', { machine: node.label })}
        badge={rule.enabled && node.here && !node.ready && <StatusBadge status="error">{t('browser.proxy.offline')}</StatusBadge>}
      />
    </span>
  );
}

function RuleForm({ rule, m, onDone }: { rule?: ProxyRule; m?: string; onDone(): void }) {
  const machines = useStore((s) => s.machines);
  const order = useStore((s) => s.order);
  const nodes = useMemo<DropdownItem[]>(
    () => order.filter((id) => machines[id] && canProxy(id)).map((id) => ({ value: id, label: machines[id]!.label })),
    [machines, order],
  );
  const [machine, setMachine] = useState(() => rule?.machine ?? (nodes.find((n) => n.value === m) ?? nodes[0])?.value);
  return (
    <span className="ports-new" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <Dropdown<string>
        className="ports-new-machine"
        items={nodes}
        keepOrder
        value={machine ?? ''}
        onChange={setMachine}
        label={t('browser.proxy.node')}
        aria-label={t('browser.proxy.node')}
      />
      <InlineForm
        className="ports-form"
        label={t(rule ? 'browser.proxy.edit' : 'browser.proxy.add')}
        layout="row"
        actions="icons"
        autoFocus
        fields={[
          {
            name: 'pattern',
            label: t('browser.proxy.host'),
            placeholder: t('browser.proxy.hostPlaceholder'),
            value: rule?.pattern ?? '',
            required: true,
            grow: true,
            validate: (v) => (proxyPattern(v) ? undefined : t('browser.proxy.error.invalid_pattern')),
          },
        ]}
        submitLabel={t(rule ? 'browser.forwardsPanel.save' : 'browser.proxy.add')}
        disabledReason={machine ? undefined : { text: t('browser.proxy.noNode') }}
        onSubmit={async (v) => {
          await setProxyRule({
            pattern: v.pattern!,
            machine: machine!,
            enabled: rule?.enabled ?? true,
            ...(rule ? { replaces: rule.pattern } : {}),
          });
          onDone();
        }}
        onCancel={onDone}
      />
    </span>
  );
}
