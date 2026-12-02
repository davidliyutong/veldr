import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { CheckCircle2, KeyRound, XCircle } from 'lucide-react';
import { api, type DeviceCodeInfo } from '../api/index.ts';
import { CenteredLayout } from '../components/CenteredLayout.tsx';
import { Badge, Banner, DetailRow, LoadingState } from '../components/Ui.tsx';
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
      <div className="form-stack" style={{ alignItems: 'center', textAlign: 'center', padding: '12px 0' }}>
        {approved ? (
          <CheckCircle2 size={44} style={{ color: 'var(--ds-status-done)' }} />
        ) : (
          <XCircle size={44} style={{ color: 'var(--ds-color-muted)' }} />
        )}
        <div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>{approved ? t('device.approvedTitle') : t('device.deniedTitle')}</div>
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            {approved ? t('device.approvedDesc') : t('device.deniedDesc')}
          </p>
        </div>
        <Link to="/settings" className="btn btn-secondary">
          {t('device.backToAccount')}
        </Link>
      </div>
    );
  } else if (!code) {
    body = (
      <form className="form-stack" onSubmit={handleLookup}>
        <div className="field">
          <label htmlFor="device-code-input" className="field-label">
            {t('device.enterCode')}
          </label>
          <input
            id="device-code-input"
            name="code"
            className="input code-input"
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            placeholder="XXXX-XXXX"
            autoFocus
            required
          />
        </div>
        <button type="submit" className="btn btn-primary btn-full btn-lg">
          {t('device.lookup')}
        </button>
      </form>
    );
  } else if (loading) {
    body = <LoadingState />;
  } else if (loadError != null || !info || info.status !== 'pending' || isExpired(info.expires_at)) {
    body = (
      <div className="form-stack">
        <Banner variant="error" title={t('device.invalid')} />
        <div className="form-grid-2">
          <button
            type="button"
            className="btn btn-secondary btn-full"
            onClick={() => {
              setCodeInput('');
              setParams({});
            }}
          >
            {t('device.tryAnother')}
          </button>
          <Link to="/settings" className="btn btn-ghost btn-full">
            {t('device.backToAccount')}
          </Link>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="form-stack">
        {actionError != null && <Banner variant="error" title={errMsg(actionError)} />}

        <div>
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            {t('device.codeLabel')}
          </p>
          <div className="device-code-box">{info.user_code}</div>
        </div>

        <div className="detail-list">
          <DetailRow label={t('device.client')}>{info.client_name}</DetailRow>
          <DetailRow label={t('device.deviceClass')}>
            <Badge variant="accent">{deviceClassLabel(info.device_class)}</Badge>
          </DetailRow>
          <DetailRow label={t('device.requested')}>{formatRelative(info.created_at, locale)}</DetailRow>
          <DetailRow label={t('device.expires')}>{formatRelative(info.expires_at, locale)}</DetailRow>
          <DetailRow label={t('device.account')}>{displayName(user)}</DetailRow>
        </div>

        <div className="form-grid-2">
          <button type="button" className="btn btn-secondary btn-lg btn-full" disabled={busy} onClick={() => handleDecision(false)}>
            {t('device.deny')}
          </button>
          <button type="button" className="btn btn-primary btn-lg btn-full" disabled={busy} onClick={() => handleDecision(true)}>
            {busy && <span className="spinner spinner-sm" />}
            <span>{t('device.approve')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <CenteredLayout icon={<KeyRound size={22} />} title={t('device.title')} subtitle={t('device.subtitle')}>
      {body}
    </CenteredLayout>
  );
}
