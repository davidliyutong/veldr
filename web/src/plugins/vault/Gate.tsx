// The vault panel's gate, one thin bar under its header: unlocked on this
// page (with Lock), locked (the passphrase, Unlock, and biometrics where
// they unlock), or view only; a vault without a passphrase yet asks for one
// in a card instead, and changing it opens one below the bar. Changing the
// passphrase, requiring it next time and the vault's settings are in the
// panel's "⋯" (gateMenu). A lock forgets the vault's key: biometrics unlock
// a locked vault only by an unlock entry of theirs, and only within
// vault.passphraseDays of the passphrase (docs/features/30-variable-vault.md).
import { useEffect, useRef, useState } from 'react';
import { Fingerprint, KeyRound, Lock, LockOpen, Settings, ShieldCheck } from 'lucide-react';
import { useStore } from '../../state/store';
import { t } from '../../i18n';
import { settingValue } from '../../settings';
import { IconButton, NoticeBar, showToast, Tooltip, type MenuEntry } from '../../ui';
import { errorText, loadVault, lockVault, openSession, openSessionWithProof, setPassphrase, useVault, VaultError } from './api';
import { StrengthBar, noManager } from './fields';
import { prove, unlockWays, unlockWithDesktop, unlockWithPrf, ways } from './proof';
import { unlockWayName, useCanUnlock, useWayName } from './useWay';

/** When the passphrase was set, so that one the user did not choose shows
 * (on hover). */
function useSince(): string | undefined {
  const at = useVault((s) => s.status?.passphraseSet);
  return at ? t('vault.passphraseSince', { date: new Date(at).toLocaleString() }) : undefined;
}

/** The bar's icon, with when the passphrase was set in its Tooltip. */
function GateIcon({ icon: Icon, since }: { icon: typeof Lock; since?: string }) {
  return (
    <Tooltip content={since}>
      <span className="vault-gate-icon" data-since={since ? '' : undefined}>
        <Icon aria-hidden />
      </span>
    </Tooltip>
  );
}

/** Loads the vault again a moment after the auto-lock's time, should the
 * hub's word that it locked not reach this page. */
function useLockReload() {
  const lockAt = useVault((s) => (s.session ? s.autoLock?.lockAt : undefined));
  useEffect(() => {
    const at = lockAt ? Date.parse(lockAt) : NaN;
    if (Number.isNaN(at)) return;
    // setTimeout takes at most 2^31-1 ms.
    const id = setTimeout(() => void loadVault(), Math.min(Math.max(at - Date.now() + 1000, 1000), 2 ** 31 - 1));
    return () => clearTimeout(id);
  }, [lockAt]);
}

/** The ways this page unlocks a locked vault by an unlock entry. */
function useUnlockEntry() {
  const locked = useVault((s) => !!s.status?.locked);
  const unlock = useVault((s) => s.unlock);
  const canUnlock = useCanUnlock();
  return unlockWays(locked ? unlock : undefined, canUnlock);
}

/** The gate's items of the panel's "⋯": change the passphrase, lock,
 * require the passphrase for the next unlock (byUnlock: the locked bar
 * offers biometrics, Gate's onUnlockEntry), the vault's settings. */
export function useGateMenu(changing: boolean, setChanging: (on: boolean) => void, byUnlock: boolean): () => MenuEntry[] {
  const status = useVault((s) => s.status);
  const session = useVault((s) => s.session);
  const viewOnly = useStore((s) => s.viewOnly);
  return () => {
    const out: MenuEntry[] = [];
    if (status && !status.setup && !viewOnly) {
      if (session) {
        out.push(
          {
            label: t('vault.changePassphrase'),
            icon: <KeyRound />,
            run: () => setChanging(!changing),
          },
          { label: t('vault.lock'), icon: <Lock />, run: () => void lockVault() },
        );
      } else if (byUnlock) {
        out.push({
          label: t('vault.gate.forget'),
          icon: <ShieldCheck />,
          run: () => void lockVault(true).catch((e: unknown) => showToast(errorText(e), 'error')),
        });
      }
    }
    out.push({ label: t('vault.settings'), icon: <Settings />, run: () => useStore.getState().openSettings({ page: 'vault' }) });
    return out;
  };
}

/** The vault's gate: a passphrase to create, the bar that unlocks this
 * page's session, the session's bar. */
export function Gate({
  changing,
  onChanging,
  onUnlockEntry,
}: {
  changing: boolean;
  onChanging(on: boolean): void;
  /** Whether the locked bar offers biometrics by an unlock entry. */
  onUnlockEntry(on: boolean): void;
}) {
  const status = useVault((s) => s.status)!;
  const session = useVault((s) => s.session);
  const viewOnly = useStore((s) => s.viewOnly);
  const since = useSince();
  useLockReload();
  if (viewOnly) return <NoticeBar icon={Lock} text={t('vault.viewOnly')} data-vault-gate="view-only" />;
  if (status.setup) return <PassphraseCard kind="create" />;
  if (!session) return <UnlockBar onUnlockEntry={onUnlockEntry} />;
  return (
    <>
      <NoticeBar
        tone="success"
        icon={<GateIcon icon={LockOpen} since={since} />}
        text={t('vault.session.open')}
        actions={[{ label: t('vault.lock'), onPress: () => void lockVault(), 'data-action': 'lock' }]}
        data-vault-gate="session"
      />
      {changing && <PassphraseCard kind="change" onDone={() => onChanging(false)} />}
    </>
  );
}

/** Creating the passphrase, or changing it. */
function PassphraseCard({ kind, onDone }: { kind: 'create' | 'change'; onDone?(): void }) {
  const guard = useVault((s) => s.guard);
  const [old, setOld] = useState('');
  const [pass, setPass] = useState('');
  const [repeat, setRepeat] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // A new passphrase removes what was added with the old one.
  const resets = kind === 'change' && !!guard && (guard.authenticators.length > 0 || (guard.exempt?.length ?? 0) > 0);
  const submit = async () => {
    setErr('');
    if (pass !== repeat) return setErr(t('vault.error.mismatch'));
    setBusy(true);
    try {
      await setPassphrase(pass, kind === 'change' ? old : undefined);
      onDone?.();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="vault-gate vault-gate-card"
      data-gate={kind}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="vault-gate-head">
        <ShieldCheck />
        <b>{t(`vault.gate.${kind}.title`)}</b>
      </div>
      {kind === 'change' && (
        <input
          className="input"
          type="password"
          {...noManager}
          autoFocus
          placeholder={t('vault.passphraseCurrent')}
          aria-label={t('vault.passphraseCurrent')}
          value={old}
          onChange={(e) => setOld(e.target.value)}
        />
      )}
      <input
        className="input"
        type="password"
        {...noManager}
        autoFocus={kind !== 'change'}
        placeholder={t('vault.passphraseNew')}
        aria-label={t('vault.passphraseNew')}
        value={pass}
        onChange={(e) => setPass(e.target.value)}
      />
      <StrengthBar value={pass} />
      <input
        className="input"
        type="password"
        {...noManager}
        placeholder={t('vault.passphraseRepeat')}
        aria-label={t('vault.passphraseRepeat')}
        value={repeat}
        onChange={(e) => setRepeat(e.target.value)}
      />
      <p className="vault-hint">{t('vault.gate.hint')}</p>
      {resets && (
        <p className="vault-hint" data-note="resets">
          {t('vault.gate.change.resets')}
        </p>
      )}
      {err && <div className="callout error">{err}</div>}
      <div className="vault-gate-actions">
        {onDone && (
          <button type="button" onClick={onDone}>
            {t('dialog.cancel')}
          </button>
        )}
        <button className="primary" type="submit" disabled={busy || pass.length < 8 || !repeat || (kind === 'change' && !old)}>
          {t(`vault.gate.${kind}.button`)}
        </button>
      </div>
    </form>
  );
}

/** The days within which biometrics unlock after the passphrase (the
 * setting vault.passphraseDays), for the message that it is due. */
function passphraseDays(): number {
  const v = settingValue('vault.passphraseDays');
  return typeof v === 'number' && v > 0 ? v : 14;
}

/** Unlocking this page's session, in one line: the passphrase and Unlock,
 * then biometrics where they serve: a vault unlocked (another page's
 * session) by an authenticator's proof; a locked one by an unlock entry
 * this page can use (the desktop app's key, a credential's PRF), while the
 * passphrase is not due. What went wrong shows under the line. */
function UnlockBar({ onUnlockEntry }: { onUnlockEntry(on: boolean): void }) {
  const locked = useVault((s) => !!s.status?.locked);
  const guard = useVault((s) => s.guard);
  const unlock = useVault((s) => s.unlock);
  const since = useSince();
  const w = ways(locked ? null : guard);
  const wayName = useWayName(w);
  const u = useUnlockEntry();
  const byUnlock = !!u.desktop || u.prf;
  const byProof = !locked && (w.desktop || w.webauthn);
  useEffect(() => {
    onUnlockEntry(byUnlock);
    return () => onUnlockEntry(false);
  }, [byUnlock, onUnlockEntry]);
  const field = useRef<HTMLInputElement>(null);
  const [pass, setPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr('');
    setBusy(true);
    try {
      await openSession(pass);
      setPass('');
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // An authenticator's proof opens a session of the unlocked vault.
  const withProof = async () => {
    setErr('');
    setBusy(true);
    try {
      const proof = await prove({ for: 'session' });
      if (proof) await openSessionWithProof(proof);
      else setErr(t('vault.proof.cancelled'));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // An unlock entry unlocks the locked vault; a cancel says nothing.
  const withUnlock = async () => {
    setErr('');
    setBusy(true);
    try {
      await (u.desktop ? unlockWithDesktop() : unlockWithPrf());
    } catch (e) {
      const code = e instanceof VaultError ? e.code : '';
      if (code === 'passphrase_due') setErr(t('vault.gate.due', { days: passphraseDays() }));
      else if (code === 'unlock_stale') setErr(t('vault.gate.stale'));
      else setErr(errorText(e));
      if (code === 'passphrase_due' || code === 'unlock_stale') {
        field.current?.focus();
        // What the list offers changed with it.
        void loadVault();
      }
    } finally {
      setBusy(false);
    }
  };
  const due = byUnlock && unlock?.due ? new Date(unlock.due) : undefined;
  const running = busy ? ('running' as const) : undefined;
  return (
    <form
      className="vault-gate vault-unlock"
      data-vault-gate="locked"
      aria-label={t('vault.gate.unlock.title')}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="vault-unlock-row">
        <GateIcon icon={Lock} since={since} />
        <input
          ref={field}
          className="input"
          type="password"
          {...noManager}
          placeholder={t('vault.passphrase')}
          aria-label={t('vault.passphrase')}
          value={pass}
          onChange={(e) => setPass(e.target.value)}
        />
        <button className="primary sm" type="submit" disabled={busy || !pass}>
          {t('vault.unlock')}
        </button>
        {byProof && (
          <IconButton
            icon={Fingerprint}
            label={t('vault.gate.withProof', { way: wayName })}
            data-action="proof-session"
            disabledReason={running}
            onPress={() => void withProof()}
          />
        )}
        {byUnlock && (
          <IconButton
            icon={Fingerprint}
            label={t('vault.gate.withProof', { way: unlockWayName(u) })}
            data-action="unlock-biometric"
            disabledReason={running}
            onPress={() => void withUnlock()}
          />
        )}
      </div>
      {due && !Number.isNaN(due.getTime()) && (
        <p className="vault-hint" data-note="due">
          {t('vault.gate.until', { date: due.toLocaleDateString() })}
        </p>
      )}
      {err && <div className="callout error">{err}</div>}
    </form>
  );
}
