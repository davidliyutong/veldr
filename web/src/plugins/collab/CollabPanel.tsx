// Right-sidebar panel for Agent Collaboration:
//   - Workspaces tab: per-workspace Collaboration MCP & Managed Config toggles (default OFF)
//   - Agents & Wake tab: active sessions, per-recipient auto-wake opt-in & cross-workspace access
//   - Mailbox tab: session inbox viewer (16 KiB / 500 / 7d)
//   - Managed Config tab: Git-backed skills/agents/rules/mcp publisher with executable MCP confirmation & node activation
import { useEffect, useState } from 'react';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import { t, type MessageKey } from '../../i18n';
import { useStore } from '../../state/store';
import {
  activateManagedConfig,
  clearPendingConfirmation,
  collabErrorText,
  loadCollab,
  loadMailbox,
  publishManagedConfig,
  setSessionPermissions,
  setSessionWake,
  setWorkspaceToggles,
  useCollab,
  type CollabConfigFile,
  type CrossWorkspaceMode,
  type PermissionTier,
} from './api';
import './collab.css';

type TabId = 'workspaces' | 'agents' | 'mailbox' | 'config';

export function CollabPanel() {
  const [tab, setTab] = useState<TabId>('workspaces');
  const loading = useCollab((s) => s.loading);
  const error = useCollab((s) => s.error);
  const viewOnly = useStore((s) => s.viewOnly);

  useEffect(() => {
    void loadCollab();
  }, []);

  return (
    <div className="collab-panel" data-panel="collab">
      <div className="collab-panel-bar">
        <div className="collab-tabs" role="tablist">
          {(['workspaces', 'agents', 'mailbox', 'config'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? 'collab-tab active' : 'collab-tab'}
              data-tab={id}
              onClick={() => setTab(id)}
            >
              {t(`collab.tab.${id}` as MessageKey)}
            </button>
          ))}
        </div>
        <button type="button" className="ghost sm" aria-label={t('collab.refresh')} onClick={() => void loadCollab()}>
          <RefreshCw />
        </button>
      </div>
      {viewOnly && <div className="callout">{t('collab.viewOnly')}</div>}
      {error && <div className="callout error">{error}</div>}
      {loading && <div className="collab-hint">{t('collab.loading')}</div>}
      {tab === 'workspaces' && <WorkspacesTab viewOnly={viewOnly} />}
      {tab === 'agents' && <AgentsTab viewOnly={viewOnly} />}
      {tab === 'mailbox' && <MailboxTab />}
      {tab === 'config' && <ManagedConfigTab viewOnly={viewOnly} />}
    </div>
  );
}

function WorkspacesTab({ viewOnly }: { viewOnly: boolean }) {
  const workspaces = useCollab((s) => s.workspaces);
  const machines = useStore((s) => s.machines);
  const nodeIds = Object.keys(machines);
  const [nodeId, setNodeId] = useState(() => nodeIds[0] ?? 'local');
  const [workspaceId, setWorkspaceId] = useState('default');
  const [mcpEnabled, setMcpEnabled] = useState(false);
  const [managedConfigEnabled, setManagedConfigEnabled] = useState(false);
  const [crossMode, setCrossMode] = useState<CrossWorkspaceMode>('always_ask');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const apply = async (
    n: string,
    w: string,
    patch: { mcpEnabled?: boolean; managedConfigEnabled?: boolean; crossWorkspaceMode?: CrossWorkspaceMode },
  ) => {
    setBusy(true);
    setErr('');
    try {
      await setWorkspaceToggles(n, w, patch);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="collab-section">
      <p className="collab-hint">{t('collab.workspaces.hint')}</p>
      {err && <div className="callout error">{err}</div>}
      {workspaces.length === 0 ? (
        <div className="collab-hint">{t('collab.workspaces.empty')}</div>
      ) : (
        <div className="collab-list">
          {workspaces.map((ws) => (
            <div key={ws.workspaceKey} className="collab-row" data-workspace={ws.workspaceKey}>
              <div className="collab-row-head">
                <strong>
                  {ws.nodeId}/{ws.workspaceId}
                </strong>
              </div>
              <div className="collab-toggles">
                <label className="collab-toggle">
                  <input
                    type="checkbox"
                    checked={ws.mcpEnabled}
                    disabled={viewOnly || busy}
                    data-toggle="mcp"
                    onChange={(e) => void apply(ws.nodeId, ws.workspaceId, { mcpEnabled: e.target.checked })}
                  />
                  <span>{t('collab.workspaces.mcp')}</span>
                </label>
                <label className="collab-toggle">
                  <input
                    type="checkbox"
                    checked={ws.managedConfigEnabled}
                    disabled={viewOnly || busy}
                    data-toggle="managedConfig"
                    onChange={(e) => void apply(ws.nodeId, ws.workspaceId, { managedConfigEnabled: e.target.checked })}
                  />
                  <span>{t('collab.workspaces.managedConfig')}</span>
                </label>
                <label className="collab-select-row">
                  <span>{t('collab.workspaces.crossMode')}</span>
                  <select
                    value={ws.crossWorkspaceMode}
                    disabled={viewOnly || busy}
                    onChange={(e) => void apply(ws.nodeId, ws.workspaceId, { crossWorkspaceMode: e.target.value as CrossWorkspaceMode })}
                  >
                    <option value="always_ask">{t('collab.workspaces.crossAlwaysAsk')}</option>
                    <option value="full_access">{t('collab.workspaces.crossFullAccess')}</option>
                  </select>
                </label>
              </div>
            </div>
          ))}
        </div>
      )}
      {!viewOnly && (
        <form
          className="collab-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!nodeId.trim() || !workspaceId.trim()) return;
            void apply(nodeId.trim(), workspaceId.trim(), {
              mcpEnabled,
              managedConfigEnabled,
              crossWorkspaceMode: crossMode,
            });
          }}
        >
          <div className="collab-form-title">{t('collab.workspaces.addTitle')}</div>
          <label className="collab-field">
            <span>{t('collab.workspaces.node')}</span>
            <input className="input" value={nodeId} onChange={(e) => setNodeId(e.target.value)} />
          </label>
          <label className="collab-field">
            <span>{t('collab.workspaces.workspace')}</span>
            <input
              className="input"
              value={workspaceId}
              placeholder={t('collab.workspaces.workspacePlaceholder')}
              onChange={(e) => setWorkspaceId(e.target.value)}
            />
          </label>
          <label className="collab-toggle">
            <input type="checkbox" checked={mcpEnabled} onChange={(e) => setMcpEnabled(e.target.checked)} />
            <span>{t('collab.workspaces.mcp')}</span>
          </label>
          <label className="collab-toggle">
            <input type="checkbox" checked={managedConfigEnabled} onChange={(e) => setManagedConfigEnabled(e.target.checked)} />
            <span>{t('collab.workspaces.managedConfig')}</span>
          </label>
          <label className="collab-select-row">
            <span>{t('collab.workspaces.crossMode')}</span>
            <select value={crossMode} onChange={(e) => setCrossMode(e.target.value as CrossWorkspaceMode)}>
              <option value="always_ask">{t('collab.workspaces.crossAlwaysAsk')}</option>
              <option value="full_access">{t('collab.workspaces.crossFullAccess')}</option>
            </select>
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {t('collab.workspaces.save')}
          </button>
        </form>
      )}
    </div>
  );
}

function AgentsTab({ viewOnly }: { viewOnly: boolean }) {
  const sessions = useCollab((s) => s.sessions);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleWake = async (sessionId: string, enabled: boolean) => {
    setBusy(true);
    setErr('');
    try {
      await setSessionWake(sessionId, enabled);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const updatePerm = async (sessionId: string, patch: { tier?: PermissionTier; crossWorkspace?: CrossWorkspaceMode }) => {
    setBusy(true);
    setErr('');
    try {
      await setSessionPermissions(sessionId, patch);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="collab-section">
      <p className="collab-hint">{t('collab.agents.hint')}</p>
      {err && <div className="callout error">{err}</div>}
      {sessions.length === 0 ? (
        <div className="collab-hint">{t('collab.agents.empty')}</div>
      ) : (
        <div className="collab-list">
          {sessions.map((s) => (
            <div key={s.sessionId} className="collab-row" data-session={s.sessionId}>
              <div className="collab-row-head">
                <strong>{s.sessionId}</strong>
                <span className="collab-badge">{s.agentKind}</span>
              </div>
              <div className="collab-card-meta">
                {s.nodeId}/{s.workspaceId} · {s.cwd}
              </div>
              <div className="collab-toggles">
                <label className="collab-toggle">
                  <input
                    type="checkbox"
                    checked={s.wakeEnabled}
                    disabled={viewOnly || busy}
                    data-toggle="wake"
                    onChange={(e) => void toggleWake(s.sessionId, e.target.checked)}
                  />
                  <span>{t('collab.agents.wake')}</span>
                </label>
                <label className="collab-select-row">
                  <span>{t('collab.agents.tier')}</span>
                  <select
                    value={s.permissions.tier}
                    disabled={viewOnly || busy}
                    onChange={(e) => void updatePerm(s.sessionId, { tier: e.target.value as PermissionTier })}
                  >
                    <option value="restricted">{t('collab.agents.tier.restricted')}</option>
                    <option value="standard">{t('collab.agents.tier.standard')}</option>
                    <option value="full_access">{t('collab.agents.tier.full_access')}</option>
                  </select>
                </label>
                <label className="collab-select-row">
                  <span>{t('collab.workspaces.crossMode')}</span>
                  <select
                    value={s.permissions.crossWorkspace}
                    disabled={viewOnly || busy}
                    onChange={(e) => void updatePerm(s.sessionId, { crossWorkspace: e.target.value as CrossWorkspaceMode })}
                  >
                    <option value="always_ask">{t('collab.workspaces.crossAlwaysAsk')}</option>
                    <option value="full_access">{t('collab.workspaces.crossFullAccess')}</option>
                  </select>
                </label>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MailboxTab() {
  const sessions = useCollab((s) => s.sessions);
  const mailboxBySession = useCollab((s) => s.mailboxBySession);
  const [selected, setSelected] = useState(() => sessions[0]?.sessionId ?? '');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!selected && sessions.length > 0) setSelected(sessions[0]!.sessionId);
  }, [selected, sessions]);

  useEffect(() => {
    if (!selected) return;
    setErr('');
    void loadMailbox(selected).catch((e) => setErr(collabErrorText(e)));
  }, [selected]);

  const messages = selected ? (mailboxBySession[selected] ?? []) : [];

  return (
    <div className="collab-section">
      <p className="collab-hint">{t('collab.mailbox.hint')}</p>
      <label className="collab-select-row">
        <span>{t('collab.mailbox.selectSession')}</span>
        <select value={selected} onChange={(e) => setSelected(e.target.value)}>
          {sessions.map((s) => (
            <option key={s.sessionId} value={s.sessionId}>
              {s.sessionId} ({s.agentKind})
            </option>
          ))}
        </select>
      </label>
      {err && <div className="callout error">{err}</div>}
      {messages.length === 0 ? (
        <div className="collab-hint">{t('collab.mailbox.empty')}</div>
      ) : (
        <div className="collab-list">
          {messages.map((m) => (
            <div key={m.id} className="collab-row" data-message={m.id}>
              <div className="collab-row-head">
                <strong>{m.subject || m.id}</strong>
                <span className="collab-badge">{m.readAt ? t('collab.mailbox.read') : t('collab.mailbox.unread')}</span>
              </div>
              <div className="collab-card-meta">
                {t('collab.mailbox.from', { from: m.fromSessionId })} · {t('collab.mailbox.chain', { chain: m.chainId })}
              </div>
              <pre className="collab-message-body">{m.body}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ManagedConfigTab({ viewOnly }: { viewOnly: boolean }) {
  const initialFiles = useCollab((s) => s.configFiles);
  const releases = useCollab((s) => s.configReleases);
  const activations = useCollab((s) => s.nodeActivations);
  const pendingConfirmation = useCollab((s) => s.pendingConfirmation);
  const machines = useStore((s) => s.machines);

  const [draftFiles, setDraftFiles] = useState<CollabConfigFile[]>(() => initialFiles);
  const [newPath, setNewPath] = useState('rules/safety.md');
  const [newContent, setNewContent] = useState('');
  const [summary, setSummary] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (draftFiles.length === 0 && initialFiles.length > 0) setDraftFiles(initialFiles);
  }, [draftFiles.length, initialFiles]);

  const addFile = () => {
    const p = newPath.trim();
    if (!p) return;
    setDraftFiles((prev) => [...prev.filter((f) => f.path !== p), { path: p, content: newContent }]);
    setNewContent('');
  };

  const removeFile = (path: string) => {
    setDraftFiles((prev) => prev.filter((f) => f.path !== path));
  };

  const doPublish = async (confirm = false) => {
    setBusy(true);
    setErr('');
    try {
      await publishManagedConfig({
        files: draftFiles.map((f) => ({ path: f.path, content: f.content })),
        summary: summary.trim() || undefined,
        ...(confirm && pendingConfirmation ? { confirmExecutableMcp: true, confirmationToken: pendingConfirmation.confirmationToken } : {}),
      });
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const doActivate = async (version?: string) => {
    const nodeIds = Object.keys(machines);
    if (nodeIds.length === 0) return;
    setBusy(true);
    setErr('');
    try {
      await activateManagedConfig(nodeIds, version);
    } catch (e) {
      setErr(collabErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="collab-section">
      <p className="collab-hint">{t('collab.config.hint')}</p>
      {err && <div className="callout error">{err}</div>}
      {pendingConfirmation && (
        <div className="collab-confirm-box" role="alertdialog" data-exec-mcp-confirm="">
          <div className="collab-card-head">
            <ShieldAlert />
            <strong>{t('collab.config.confirmTitle')}</strong>
          </div>
          <p className="collab-hint">{t('collab.config.confirmHint')}</p>
          <ul className="collab-exec-list">
            {pendingConfirmation.executableMcp.map((entry) => (
              <li key={`${entry.path}:${entry.serverName}`}>
                <code>{entry.path}</code> · <strong>{entry.serverName}</strong>:{' '}
                <code>
                  {entry.command} {entry.args.join(' ')}
                </code>
              </li>
            ))}
          </ul>
          <div className="collab-card-actions">
            <button type="button" className="ghost" disabled={busy} onClick={() => clearPendingConfirmation()}>
              {t('collab.config.cancelConfirm')}
            </button>
            <button type="button" className="primary" data-confirm-exec-mcp="" disabled={busy} onClick={() => void doPublish(true)}>
              {t('collab.config.confirmPublish')}
            </button>
          </div>
        </div>
      )}
      {!viewOnly && (
        <div className="collab-form">
          <label className="collab-field">
            <span>{t('collab.config.path')}</span>
            <input
              className="input"
              value={newPath}
              placeholder={t('collab.config.pathPlaceholder')}
              onChange={(e) => setNewPath(e.target.value)}
            />
          </label>
          <label className="collab-field">
            <span>{t('collab.config.content')}</span>
            <textarea className="input collab-textarea" rows={4} value={newContent} onChange={(e) => setNewContent(e.target.value)} />
          </label>
          <button type="button" disabled={busy || !newPath.trim()} onClick={addFile}>
            {t('collab.config.addFile')}
          </button>
          {draftFiles.length > 0 && (
            <div className="collab-list">
              {draftFiles.map((f) => (
                <div key={f.path} className="collab-file-item">
                  <code>{f.path}</code>
                  <button type="button" className="ghost sm" onClick={() => removeFile(f.path)}>
                    {t('collab.config.removeFile')}
                  </button>
                </div>
              ))}
            </div>
          )}
          <label className="collab-field">
            <span>{t('collab.config.summary')}</span>
            <input
              className="input"
              value={summary}
              placeholder={t('collab.config.summaryPlaceholder')}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          <button type="button" className="primary" data-publish-config="" disabled={busy} onClick={() => void doPublish(false)}>
            {t('collab.config.publish')}
          </button>
        </div>
      )}
      <div className="collab-form-title">{t('collab.config.releases')}</div>
      {releases.length === 0 ? (
        <div className="collab-hint">{t('collab.config.noReleases')}</div>
      ) : (
        <div className="collab-list">
          {releases.map((r) => (
            <div key={r.version} className="collab-row" data-release={r.version}>
              <div className="collab-row-head">
                <strong>{r.version}</strong>
                <span className="collab-badge">{r.fileCount}</span>
              </div>
              <div className="collab-card-meta">{r.summary}</div>
              {!viewOnly && (
                <button type="button" className="sm" disabled={busy} onClick={() => void doActivate(r.version)}>
                  {t('collab.config.activate')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {activations.length > 0 && (
        <div className="collab-list">
          {activations.map((a) => (
            <div key={a.nodeId} className="collab-row">
              <div>{t('collab.config.activeOn', { node: a.nodeId, version: a.activeVersion ?? '-' })}</div>
              <div className="collab-card-meta">{t('collab.config.retained', { versions: a.retainedVersions.join(', ') })}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
