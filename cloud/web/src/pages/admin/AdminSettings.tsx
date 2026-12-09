import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type AdminSettings, type AdminSettingsPatch } from '../../api/index.ts';
import { CopyField } from '../../components/CopyField.tsx';
import { MfaBanner } from '../../components/MfaBanner.tsx';
import { Banner, ErrorState, LoadingState, PasswordInput, Section, Switch } from '../../components/Ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { useSession } from '../../lib/session.tsx';
import { useToast } from '../../lib/toast.tsx';

export function AdminSettingsPage() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.admin.settings();
      setSettings(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>{t('adminSettings.title')}</h1>
          <p>{t('adminSettings.subtitle')}</p>
        </div>
      </div>

      <div className="page-stack">
        <MfaBanner />
        {error != null && <ErrorState error={error} onRetry={() => void load()} />}
        {loading && !settings ? (
          <LoadingState />
        ) : (
          settings && (
            <>
              <SiteSettingsSection settings={settings} onSaved={setSettings} />
              <OidcSettingsSection settings={settings} onSaved={setSettings} />
            </>
          )
        )}
      </div>
    </div>
  );
}

function useSettingsSave(onSaved: (next: AdminSettings) => void) {
  const { t, errMsg } = useI18n();
  const { refresh } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const save = async (patch: AdminSettingsPatch) => {
    setBusy(true);
    try {
      const updated = await api.admin.saveSettings(patch);
      onSaved(updated);
      toast.success(t('adminSettings.saved'));
      await refresh().catch(() => undefined);
    } catch (err) {
      toast.error(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return { busy, save };
}

function SiteSettingsSection({ settings, onSaved }: { settings: AdminSettings; onSaved: (next: AdminSettings) => void }) {
  const { t } = useI18n();
  const { busy, save } = useSettingsSave(onSaved);
  const [name, setName] = useState(settings.site.name);

  useEffect(() => {
    setName(settings.site.name);
  }, [settings.site.name]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void save({ site: { name: name.trim() } });
  };

  return (
    <Section title={t('adminSettings.site')}>
      <form className="form-stack" onSubmit={handleSubmit}>
        <div className="field" style={{ maxWidth: 420 }}>
          <label htmlFor="site-name" className="field-label">
            {t('adminSettings.siteName')}
          </label>
          <input id="site-name" name="site_name" className="input" value={name} onChange={(e) => setName(e.target.value)} required />
          <span className="field-hint">{t('adminSettings.siteNameHint')}</span>
        </div>

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim()}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('common.save')}</span>
          </button>
        </div>
      </form>
    </Section>
  );
}

function OidcSettingsSection({ settings, onSaved }: { settings: AdminSettings; onSaved: (next: AdminSettings) => void }) {
  const { t, errMsg } = useI18n();
  const { busy, save } = useSettingsSave(onSaved);

  const [enabled, setEnabled] = useState(settings.oidc.enabled);
  const [issuer, setIssuer] = useState(settings.oidc.issuer);
  const [clientId, setClientId] = useState(settings.oidc.client_id);
  const [clientSecret, setClientSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [scopes, setScopes] = useState(settings.oidc.scopes);
  const [buttonLabel, setButtonLabel] = useState(settings.oidc.button_label);
  const [adminGroup, setAdminGroup] = useState(settings.oidc.admin_group);
  const [autoRegister, setAutoRegister] = useState(settings.oidc.auto_register);
  const [allowEmailLink, setAllowEmailLink] = useState(settings.oidc.allow_email_link);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; title: string; detail?: string } | null>(null);

  useEffect(() => {
    setEnabled(settings.oidc.enabled);
    setIssuer(settings.oidc.issuer);
    setClientId(settings.oidc.client_id);
    setClientSecret('');
    setClearSecret(false);
    setScopes(settings.oidc.scopes);
    setButtonLabel(settings.oidc.button_label);
    setAdminGroup(settings.oidc.admin_group);
    setAutoRegister(settings.oidc.auto_register);
    setAllowEmailLink(settings.oidc.allow_email_link);
  }, [settings.oidc]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const oidcPatch: NonNullable<AdminSettingsPatch['oidc']> = {
      enabled,
      issuer: issuer.trim(),
      client_id: clientId.trim(),
      scopes: scopes.trim(),
      button_label: buttonLabel.trim(),
      admin_group: adminGroup.trim(),
      auto_register: autoRegister,
      allow_email_link: allowEmailLink,
    };
    if (clearSecret) {
      oidcPatch.client_secret = null;
    } else if (clientSecret) {
      oidcPatch.client_secret = clientSecret;
    }
    void save({ oidc: oidcPatch });
  };

  const handleTestDiscovery = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.admin.testOidc(issuer.trim());
      if (res.ok) {
        const algs = res.discovery?.id_token_signing_alg_values_supported;
        const authEndpoint = typeof res.discovery?.authorization_endpoint === 'string' ? res.discovery.authorization_endpoint : undefined;
        const details: string[] = [];
        if (authEndpoint) details.push(authEndpoint);
        if (Array.isArray(algs) && algs.length > 0) details.push(`algs: ${algs.join(', ')}`);
        setTestResult({
          ok: true,
          title: t('adminSettings.discoveryOk'),
          detail: details.length > 0 ? details.join(' · ') : undefined,
        });
      } else {
        setTestResult({
          ok: false,
          title: t('adminSettings.discoveryFail', { error: res.error ?? '' }),
        });
      }
    } catch (err) {
      setTestResult({ ok: false, title: errMsg(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Section title={t('adminSettings.oidc')} description={t('adminSettings.oidcDesc')}>
      <form className="form-stack" onSubmit={handleSubmit}>
        <Switch id="oidc-enabled" label={t('adminSettings.oidcEnabled')} checked={enabled} onChange={setEnabled} />

        <div className="field">
          <span className="field-label">{t('adminSettings.redirectUri')}</span>
          <CopyField value={settings.oidc.redirect_uri} label={t('adminSettings.redirectUri')} />
          <span className="field-hint">{t('adminSettings.redirectUriHint')}</span>
        </div>

        <div className="field">
          <label htmlFor="oidc-issuer" className="field-label">
            {t('adminSettings.issuer')}
          </label>
          <input
            id="oidc-issuer"
            name="issuer"
            className="input mono"
            value={issuer}
            onChange={(e) => setIssuer(e.target.value)}
            placeholder="https://auth.example.com/application/o/cloud/"
            required={enabled}
          />
          <span className="field-hint">{t('adminSettings.issuerHint')}</span>
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="oidc-client-id" className="field-label">
              {t('adminSettings.clientId')}
            </label>
            <input
              id="oidc-client-id"
              name="client_id"
              className="input mono"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              required={enabled}
            />
          </div>

          <div className="field">
            <div className="field-label">
              <label htmlFor="oidc-client-secret">{t('adminSettings.clientSecret')}</label>
              {settings.oidc.client_secret_set && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setClearSecret((prev) => !prev);
                    setClientSecret('');
                  }}
                >
                  {clearSecret ? t('adminSettings.undoClearSecret') : t('adminSettings.clearSecret')}
                </button>
              )}
            </div>
            <PasswordInput
              id="oidc-client-secret"
              name="client_secret"
              value={clientSecret}
              disabled={clearSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              autoComplete="off"
            />
            <span className="field-hint">
              {clearSecret
                ? t('adminSettings.clearSecretPending')
                : settings.oidc.client_secret_set
                  ? t('adminSettings.clientSecretSet')
                  : t('adminSettings.clientSecretNotSet')}
            </span>
          </div>

          <div className="field">
            <label htmlFor="oidc-scopes" className="field-label">
              {t('adminSettings.scopes')}
            </label>
            <input
              id="oidc-scopes"
              name="scopes"
              className="input mono"
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
              placeholder="openid profile email"
            />
          </div>

          <div className="field">
            <label htmlFor="oidc-button-label" className="field-label">
              {t('adminSettings.buttonLabel')}
            </label>
            <input
              id="oidc-button-label"
              name="button_label"
              className="input"
              value={buttonLabel}
              onChange={(e) => setButtonLabel(e.target.value)}
              placeholder="SSO"
            />
          </div>
        </div>

        <div className="field">
          <label htmlFor="oidc-admin-group" className="field-label">
            <span>
              {t('adminSettings.adminGroup')} <span className="muted small">{t('common.optional')}</span>
            </span>
          </label>
          <input
            id="oidc-admin-group"
            name="admin_group"
            className="input"
            value={adminGroup}
            onChange={(e) => setAdminGroup(e.target.value)}
            placeholder="cloud-admins"
          />
          <span className="field-hint">{t('adminSettings.adminGroupHint')}</span>
        </div>

        <Switch
          id="oidc-auto-register"
          label={t('adminSettings.autoRegister')}
          hint={t('adminSettings.autoRegisterHint')}
          checked={autoRegister}
          onChange={setAutoRegister}
        />

        <Switch
          id="oidc-allow-email-link"
          label={t('adminSettings.allowEmailLink')}
          hint={t('adminSettings.allowEmailLinkHint')}
          checked={allowEmailLink}
          onChange={setAllowEmailLink}
        />

        {testResult && <Banner variant={testResult.ok ? 'success' : 'error'} title={testResult.title} description={testResult.detail} />}

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('common.save')}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={testing || !issuer.trim()}
            onClick={() => void handleTestDiscovery()}
          >
            {testing && <span className="spinner spinner-sm" />}
            <span>{t('adminSettings.testDiscovery')}</span>
          </button>
        </div>
      </form>
    </Section>
  );
}
