// Two-factor authentication (TOTP): its state as a dot and a word, and the
// one thing to do about it. Turning it on shows the secret as a QR code and
// as text with Copy, and asks for a first code; turning it off asks for a
// code, and for the password when the account has one.
import { useState, type FormEvent } from 'react';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { CopyButton } from '../../../../../web/src/ui/CopyButton.tsx';
import { Section } from '../../../../../web/src/ui/Section.tsx';
import { api, type TotpSetupResponse } from '../../api/index.ts';
import { FormDialog } from '../../components/dialogs.tsx';
import { ActionButton, Field, PasswordInput, TextInput } from '../../components/fields.tsx';
import { Page } from '../../components/Page.tsx';
import { QrCode } from '../../components/QrCode.tsx';
import { StatusText } from '../../components/Rows.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { digitsOnly } from '../../lib/format.ts';
import { useSession, useUser } from '../../lib/session.tsx';
import { notify } from '../../lib/toast.tsx';

export function SecurityPage() {
  const { t, errMsg } = useI18n();
  const user = useUser();
  const { refresh } = useSession();

  const [setup, setSetup] = useState<TotpSetupResponse | null>(null);
  const [starting, setStarting] = useState(false);
  const [disabling, setDisabling] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<unknown>(null);

  const startSetup = async () => {
    setStarting(true);
    setDialogError(null);
    setCode('');
    try {
      setSetup(await api.auth.totpSetup());
    } catch (err) {
      notify.error(errMsg(err));
    } finally {
      setStarting(false);
    }
  };

  const enable = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setDialogError(null);
    try {
      await api.auth.totpEnable(digitsOnly(code));
      setSetup(null);
      setCode('');
      await refresh();
      notify.success(t('totp.enabledToast'));
    } catch (err) {
      setDialogError(err);
    } finally {
      setBusy(false);
    }
  };

  const disable = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setDialogError(null);
    try {
      await api.auth.totpDisable(user.has_password ? { code: digitsOnly(code), current_password: password } : { code: digitsOnly(code) });
      setDisabling(false);
      setCode('');
      setPassword('');
      await refresh();
      notify.success(t('totp.disabledToast'));
    } catch (err) {
      setDialogError(err);
    } finally {
      setBusy(false);
    }
  };

  const on = user.totp_enabled;
  return (
    <Page title={t('nav.security')} description={t('nav.security.desc')}>
      <Section title={t('totp.title')}>
        <div className="portal-state">
          {on ? <ShieldCheck className="portal-state-icon" aria-hidden /> : <ShieldOff className="portal-state-icon" aria-hidden />}
          <div className="portal-state-text">
            <StatusText status={on ? 'ready' : 'off'}>{t(on ? 'totp.on' : 'totp.off')}</StatusText>
            <p className="portal-note">{on ? t('totp.enabledDesc') : t('totp.disabledDesc')}</p>
          </div>
          {on ? (
            <ActionButton
              danger
              onPress={() => {
                setCode('');
                setPassword('');
                setDialogError(null);
                setDisabling(true);
              }}
            >
              {t('totp.disable')}
            </ActionButton>
          ) : (
            <ActionButton primary busy={starting} onPress={() => void startSetup()}>
              {t('totp.enable')}
            </ActionButton>
          )}
        </div>
      </Section>

      <FormDialog
        open={setup !== null}
        title={t('totp.setupTitle')}
        description={t('totp.scanPrompt')}
        error={dialogError}
        busy={busy}
        submitLabel={t('login.verify')}
        onSubmit={(e) => void enable(e)}
        onClose={() => setSetup(null)}
      >
        {setup && (
          <div className="portal-qr-setup">
            <QrCode text={setup.otpauth_url} label={t('totp.qrLabel')} />
            <div className="ui-field portal-field">
              <span className="ui-field-label">{t('totp.manualSecret')}</span>
              <div className="portal-copy-value">
                <code className="mono" aria-label={t('totp.manualSecret')}>
                  {setup.secret}
                </code>
                <CopyButton text={setup.secret} label={t('common.copy')} />
              </div>
            </div>
          </div>
        )}
        <Field id="totp-enable-code" label={t('login.mfaCode')}>
          <TextInput
            id="totp-enable-code"
            name="code"
            code
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
          />
        </Field>
      </FormDialog>

      <FormDialog
        open={disabling}
        title={t('totp.disableTitle')}
        description={user.has_password ? t('totp.disablePromptWithPassword') : t('totp.disablePrompt')}
        error={dialogError}
        busy={busy}
        danger
        submitLabel={t('totp.disable')}
        onSubmit={(e) => void disable(e)}
        onClose={() => setDisabling(false)}
      >
        {user.has_password && (
          <Field id="totp-disable-password" label={t('account.currentPassword')}>
            <PasswordInput
              id="totp-disable-password"
              name="current_password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
          </Field>
        )}
        <Field id="totp-disable-code" label={t('login.mfaCode')}>
          <TextInput
            id="totp-disable-code"
            name="code"
            code
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
          />
        </Field>
      </FormDialog>
    </Page>
  );
}
