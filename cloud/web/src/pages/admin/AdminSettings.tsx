// The Cloud's own settings, for administrators: the site's name, and single
// sign-on through an OpenID Connect provider. A saved client secret is never
// shown: it is kept unless a new one is typed, or cleared on Save when asked.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { CircleCheck } from 'lucide-react';
import { CopyButton } from '../../../../../web/src/ui/CopyButton.tsx';
import { Section } from '../../../../../web/src/ui/Section.tsx';
import { ErrorState, LoadingState } from '../../../../../web/src/ui/States.tsx';
import { Switch } from '../../../../../web/src/ui/Switch.tsx';
import { api, type AdminSettings, type AdminSettingsPatch } from '../../api/index.ts';
import { ActionButton, Field, FormActions, FormGrid, PasswordInput, TextInput } from '../../components/fields.tsx';
import { MfaNotice } from '../../components/MfaNotice.tsx';
import { Page } from '../../components/Page.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { useResource } from '../../lib/resource.ts';
import { useSession } from '../../lib/session.tsx';
import { notify } from '../../lib/toast.tsx';

export function AdminSettingsPage() {
  const { t, errMsg } = useI18n();
  const settings = useResource(useCallback(() => api.admin.settings(), []));
  return (
    <Page title={t('adminSettings.title')} description={t('adminSettings.subtitle')}>
      <MfaNotice />
      {settings.error != null && <ErrorState onRetry={() => void settings.reload()}>{errMsg(settings.error)}</ErrorState>}
      {settings.loading && !settings.data && <LoadingState />}
      {settings.data && (
        <>
          <SiteSection settings={settings.data} onSaved={settings.set} />
          <OidcSection settings={settings.data} onSaved={settings.set} />
        </>
      )}
    </Page>
  );
}

function useSave(onSaved: (next: AdminSettings) => void) {
  const { t, errMsg } = useI18n();
  const { refresh } = useSession();
  const [busy, setBusy] = useState(false);
  const save = async (patch: AdminSettingsPatch) => {
    setBusy(true);
    try {
      onSaved(await api.admin.saveSettings(patch));
      notify.success(t('adminSettings.saved'));
      await refresh().catch(() => undefined);
    } catch (err) {
      notify.error(errMsg(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, save };
}

function SiteSection({ settings, onSaved }: { settings: AdminSettings; onSaved(next: AdminSettings): void }) {
  const { t } = useI18n();
  const { busy, save } = useSave(onSaved);
  const [name, setName] = useState(settings.site.name);
  useEffect(() => setName(settings.site.name), [settings.site.name]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && name.trim()) void save({ site: { name: name.trim() } });
  };
  return (
    <Section title={t('adminSettings.site')}>
      <form className="portal-form" onSubmit={submit} data-form="site">
        <FormGrid>
          <Field id="site-name" label={t('adminSettings.siteName')} hint={t('adminSettings.siteNameHint')}>
            <TextInput id="site-name" name="site_name" value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
        </FormGrid>
        <FormActions>
          <ActionButton submit primary busy={busy} disabledReason={name.trim() ? undefined : { text: t('adminSettings.siteNameEmpty') }}>
            {t('common.save')}
          </ActionButton>
        </FormActions>
      </form>
    </Section>
  );
}

/** A setting that is on or off: its name and what it does, its switch at
 * the end, as a row of the desktop app's settings. */
function SwitchRow({
  id,
  label,
  hint,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  checked: boolean;
  onChange(on: boolean): void;
}) {
  return (
    <div className="portal-setting">
      <div className="portal-setting-text">
        <label htmlFor={id} className="portal-setting-title">
          {label}
        </label>
        {hint && (
          <p id={`${id}-hint`} className="portal-note">
            {hint}
          </p>
        )}
      </div>
      <Switch id={id} checked={checked} onChange={onChange} aria-describedby={hint ? `${id}-hint` : undefined} />
    </div>
  );
}

function OidcSection({ settings, onSaved }: { settings: AdminSettings; onSaved(next: AdminSettings): void }) {
  const { t, errMsg } = useI18n();
  const { busy, save } = useSave(onSaved);
  const o = settings.oidc;

  const [enabled, setEnabled] = useState(o.enabled);
  const [issuer, setIssuer] = useState(o.issuer);
  const [clientId, setClientId] = useState(o.client_id);
  const [clientSecret, setClientSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [scopes, setScopes] = useState(o.scopes);
  const [buttonLabel, setButtonLabel] = useState(o.button_label);
  const [adminGroup, setAdminGroup] = useState(o.admin_group);
  const [autoRegister, setAutoRegister] = useState(o.auto_register);
  const [allowEmailLink, setAllowEmailLink] = useState(o.allow_email_link);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; title: string; detail?: string } | null>(null);

  useEffect(() => {
    setEnabled(o.enabled);
    setIssuer(o.issuer);
    setClientId(o.client_id);
    setClientSecret('');
    setClearSecret(false);
    setScopes(o.scopes);
    setButtonLabel(o.button_label);
    setAdminGroup(o.admin_group);
    setAutoRegister(o.auto_register);
    setAllowEmailLink(o.allow_email_link);
  }, [o]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const patch: NonNullable<AdminSettingsPatch['oidc']> = {
      enabled,
      issuer: issuer.trim(),
      client_id: clientId.trim(),
      scopes: scopes.trim(),
      button_label: buttonLabel.trim(),
      admin_group: adminGroup.trim(),
      auto_register: autoRegister,
      allow_email_link: allowEmailLink,
    };
    if (clearSecret) patch.client_secret = null;
    else if (clientSecret) patch.client_secret = clientSecret;
    void save({ oidc: patch });
  };

  const testDiscovery = async () => {
    setTesting(true);
    setTest(null);
    try {
      const res = await api.admin.testOidc(issuer.trim());
      if (res.ok) {
        const algs = res.discovery?.id_token_signing_alg_values_supported;
        const auth = typeof res.discovery?.authorization_endpoint === 'string' ? res.discovery.authorization_endpoint : undefined;
        const details: string[] = [];
        if (auth) details.push(auth);
        if (Array.isArray(algs) && algs.length > 0) details.push(`algs: ${algs.join(', ')}`);
        setTest({ ok: true, title: t('adminSettings.discoveryOk'), detail: details.join(' · ') || undefined });
      } else {
        setTest({ ok: false, title: t('adminSettings.discoveryFail', { error: res.error ?? '' }) });
      }
    } catch (err) {
      setTest({ ok: false, title: errMsg(err) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Section title={t('adminSettings.oidc')} description={t('adminSettings.oidcDesc')}>
      <form className="portal-form" onSubmit={submit} data-form="oidc">
        <SwitchRow id="oidc-enabled" label={t('adminSettings.oidcEnabled')} checked={enabled} onChange={setEnabled} />
        <div className="ui-field portal-field">
          <span className="ui-field-label">{t('adminSettings.redirectUri')}</span>
          <div className="portal-copy-value">
            <code className="mono" data-redirect-uri="">
              {o.redirect_uri}
            </code>
            <CopyButton text={o.redirect_uri} label={t('common.copy')} />
          </div>
          <span className="ui-field-description">{t('adminSettings.redirectUriHint')}</span>
        </div>
        <FormGrid>
          <Field id="oidc-issuer" label={t('adminSettings.issuer')} hint={t('adminSettings.issuerHint')} span>
            <TextInput
              id="oidc-issuer"
              name="issuer"
              mono
              value={issuer}
              onChange={(e) => setIssuer(e.target.value)}
              placeholder="https://auth.example.com/application/o/cloud/"
              required={enabled}
            />
          </Field>
          <Field id="oidc-client-id" label={t('adminSettings.clientId')}>
            <TextInput
              id="oidc-client-id"
              name="client_id"
              mono
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              required={enabled}
            />
          </Field>
          <Field
            id="oidc-client-secret"
            label={t('adminSettings.clientSecret')}
            hint={
              clearSecret
                ? t('adminSettings.clearSecretPending')
                : o.client_secret_set
                  ? t('adminSettings.clientSecretSet')
                  : t('adminSettings.clientSecretNotSet')
            }
            aside={
              o.client_secret_set && (
                <button
                  type="button"
                  className="link portal-field-aside"
                  onClick={() => {
                    setClearSecret((prev) => !prev);
                    setClientSecret('');
                  }}
                >
                  {clearSecret ? t('adminSettings.undoClearSecret') : t('adminSettings.clearSecret')}
                </button>
              )
            }
          >
            <PasswordInput
              id="oidc-client-secret"
              name="client_secret"
              value={clientSecret}
              disabled={clearSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              autoComplete="off"
            />
          </Field>
          <Field id="oidc-scopes" label={t('adminSettings.scopes')}>
            <TextInput
              id="oidc-scopes"
              name="scopes"
              mono
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
              placeholder="openid profile email"
            />
          </Field>
          <Field id="oidc-button-label" label={t('adminSettings.buttonLabel')}>
            <TextInput
              id="oidc-button-label"
              name="button_label"
              value={buttonLabel}
              onChange={(e) => setButtonLabel(e.target.value)}
              placeholder="SSO"
            />
          </Field>
          <Field id="oidc-admin-group" label={t('adminSettings.adminGroup')} optional hint={t('adminSettings.adminGroupHint')} span>
            <TextInput
              id="oidc-admin-group"
              name="admin_group"
              value={adminGroup}
              onChange={(e) => setAdminGroup(e.target.value)}
              placeholder="cloud-admins"
            />
          </Field>
        </FormGrid>
        <SwitchRow
          id="oidc-auto-register"
          label={t('adminSettings.autoRegister')}
          hint={t('adminSettings.autoRegisterHint')}
          checked={autoRegister}
          onChange={setAutoRegister}
        />
        <SwitchRow
          id="oidc-allow-email-link"
          label={t('adminSettings.allowEmailLink')}
          hint={t('adminSettings.allowEmailLinkHint')}
          checked={allowEmailLink}
          onChange={setAllowEmailLink}
        />
        {test &&
          (test.ok ? (
            <div className="callout portal-callout" role="status" data-discovery="ok">
              <CircleCheck aria-hidden />
              <div>
                <div>{test.title}</div>
                {test.detail && <div className="portal-note mono">{test.detail}</div>}
              </div>
            </div>
          ) : (
            <ErrorState>{test.title}</ErrorState>
          ))}
        <FormActions>
          <ActionButton
            busy={testing}
            disabledReason={issuer.trim() ? undefined : { text: t('adminSettings.issuerEmpty') }}
            onPress={() => void testDiscovery()}
          >
            {t('adminSettings.testDiscovery')}
          </ActionButton>
          <ActionButton submit primary busy={busy}>
            {t('common.save')}
          </ActionButton>
        </FormActions>
      </form>
    </Section>
  );
}
