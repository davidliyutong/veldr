import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CheckCircle2, KeyRound, XCircle } from 'lucide-react';
import { api, type DeviceCodeInfo } from '../api/index.ts';
import { Badge } from '../../../../web/src/ui/Badge.tsx';
import { ErrorState, LoadingState } from '../../../../web/src/ui/States.tsx';
import { ActionButton, Field, TextInput } from '../components/fields.tsx';
import { FIRST_PLACE } from '../components/nav.ts';
import { CenteredLayout } from '../components/Shell.tsx';
import { useI18n, type MessageKey } from '../i18n/index.tsx';
import { displayName, formatRelative, isExpired } from '../lib/format.ts';
import { useUser } from '../lib/session.tsx';

function normalizeUserCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function DeviceAuthorizePage() {
  const { t, locale, errMsg } = useI18n();
  const user = useUser();
  const [params, setParams] = useSearchParams();
  const code = normalizeUserCode(params.get('code') ?? '');

  const [codeInput, setCodeInput] = useState(code);
  const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState<DeviceCodeInfo | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<'approved' | 'denied' | null>(null);

  useEffect(() => {
    setResult(null);
    setActionError(null);
    if (!code) {
      setInfo(null);
      setLoadError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    api.deviceCode
      .get(code)
      .then((res) => {
        if (!cancelled) setInfo(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setInfo(null);
          setLoadError(err);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [code]);

  const handleLookup = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = normalizeUserCode(codeInput);
    if (cleaned) {
      setParams({ code: cleaned });
    }
  };

  const handleDecision = async (approve: boolean) => {
    setBusy(true);
    setActionError(null);
    try {
      if (approve) {
        await api.deviceCode.approve(code);
      } else {
        await api.deviceCode.deny(code);
      }
      setResult(approve ? 'approved' : 'denied');
    } catch (err) {
      setActionError(err);
    } finally {
      setBusy(false);
    }
  };

  const deviceClassLabel = (cls: string): string => {
    const normalized = cls.toLowerCase();
    if (normalized === 'desktop' || normalized === 'mobile' || normalized === 'hub' || normalized === 'cli') {
      return t(`deviceClass.${normalized}` as MessageKey);
    }
    return cls;
  };

  let body;
  if (result) {
    const approved = result === 'approved';
    body = (
      <div className="portal-result" data-result={result}>
        {approved ? (
          <CheckCircle2 className="portal-result-icon" data-tone="success" aria-hidden />
        ) : (
          <XCircle className="portal-result-icon" aria-hidden />
        )}
        <div className="portal-result-title">{approved ? t('device.approvedTitle') : t('device.deniedTitle')}</div>
        <p className="portal-note">{approved ? t('device.approvedDesc') : t('device.deniedDesc')}</p>
        <Link to={FIRST_PLACE} className="btn">
          {t('device.backToAccount')}
        </Link>
      </div>
    );
  } else if (!code) {
    body = (
      <form className="portal-form" onSubmit={handleLookup} data-form="device-code">
        <Field id="device-code-input" label={t('device.enterCode')}>
          <TextInput
            id="device-code-input"
            name="code"
            code
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            placeholder="XXXX-XXXX"
            autoComplete="off"
            autoFocus
            required
          />
        </Field>
        <ActionButton submit primary className="portal-block-button">
          {t('device.lookup')}
        </ActionButton>
      </form>
    );
  } else if (loading) {
    body = <LoadingState />;
  } else if (loadError != null || !info || info.status !== 'pending' || isExpired(info.expires_at)) {
    body = (
      <div className="portal-form">
        <ErrorState
          action={{
            label: t('device.tryAnother'),
            onPress: () => {
              setCodeInput('');
              setParams({});
            },
          }}
        >
          {t('device.invalid')}
        </ErrorState>
        <Link to={FIRST_PLACE} className="btn ghost portal-block-button">
          {t('device.backToAccount')}
        </Link>
      </div>
    );
  } else {
    body = (
      <div className="portal-form">
        {actionError != null && <ErrorState>{errMsg(actionError)}</ErrorState>}
        <div>
          <p className="portal-note">{t('device.codeLabel')}</p>
          <div className="portal-device-code mono">{info.user_code}</div>
        </div>
        <dl className="portal-details">
          <div className="portal-detail">
            <dt>{t('device.client')}</dt>
            <dd>{info.client_name}</dd>
          </div>
          <div className="portal-detail">
            <dt>{t('device.deviceClass')}</dt>
            <dd>
              <Badge tone="accent">{deviceClassLabel(info.device_class)}</Badge>
            </dd>
          </div>
          <div className="portal-detail">
            <dt>{t('device.requested')}</dt>
            <dd>{formatRelative(info.created_at, locale)}</dd>
          </div>
          <div className="portal-detail">
            <dt>{t('device.expires')}</dt>
            <dd>{formatRelative(info.expires_at, locale)}</dd>
          </div>
          <div className="portal-detail">
            <dt>{t('device.account')}</dt>
            <dd>{displayName(user)}</dd>
          </div>
        </dl>
        <div className="portal-answer-row">
          {/* Deny first: the answer that lets in is the last, as every question of access. */}
          <ActionButton disabledReason={busy ? 'running' : undefined} onPress={() => void handleDecision(false)} data-answer="deny">
            {t('device.deny')}
          </ActionButton>
          <ActionButton primary busy={busy} onPress={() => void handleDecision(true)} data-answer="approve">
            {t('device.approve')}
          </ActionButton>
        </div>
      </div>
    );
  }

  return (
    <CenteredLayout icon={<KeyRound aria-hidden />} title={t('device.title')} subtitle={t('device.subtitle')}>
      {body}
    </CenteredLayout>
  );
}
