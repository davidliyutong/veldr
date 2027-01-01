import { ConfirmDialog, Dialog } from '@workspace/ui';
import { t } from '../../i18n';
import { entryName, PackageHashes, requirementText, packageName } from './PackageDetails';
import { batchSize, needsWarning, type PackageManager, type Review } from './packageManager';

function ReviewBody({ review, remote, warning }: { review: Review; remote: boolean; warning: boolean }) {
  const { pack } = review;
  if (review.action === 'uninstall' && review.others.length) {
    return (
      <div className="package-review">
        <p>{t(remote ? 'plugins.pack.workspace' : 'plugins.pack.device')}</p>
        <ul className="package-removals">
          {[review.pack, ...review.others].map((item) => (
            <li key={item.id} data-remove-package={item.id}>
              <strong>
                <bdi>{packageName(item)}</bdi>
              </strong>
              <span className="muted small">
                {item.title && item.id + ' · '}
                {item.version}
                {item.nextVersion && ' → ' + item.nextVersion}
              </span>
            </li>
          ))}
        </ul>
        <p>{t('plugins.pack.removal')}</p>
      </div>
    );
  }
  const previous = review.action === 'update' && (review.previous?.nextVersion ?? review.previous?.version);
  const unsigned = needsWarning(review);
  const official = review.action !== 'uninstall' && review.from === 'source' && review.source === 'registry';
  const entries = review.action === 'uninstall' ? pack.entries : [...pack.entries, ...review.plan.add.flatMap((item) => item.entries)];
  const localParts = entries.some((s) => s === 'ui' || s === 'extension');
  const batch = batchSize(review);
  return (
    <div className="package-review">
      {unsigned && (
        <p role="alert" className="callout warning">
          {t(warning ? 'plugins.pack.warning' : 'plugins.pack.risk')}
        </p>
      )}
      <dl className="settings-facts">
        <dt>{t('plugins.pack.target')}</dt>
        <dd>{t(remote ? 'plugins.pack.workspace' : 'plugins.pack.device')}</dd>
        <dt>{t('plugins.pack.id')}</dt>
        <dd>
          <strong>{pack.id}</strong>
        </dd>
        {pack.version && (
          <>
            <dt>{t('plugins.pack.version')}</dt>
            <dd>{previous ? previous + ' → ' + pack.version : pack.version}</dd>
          </>
        )}
        {!!pack.entries.length && (
          <>
            <dt>{t('plugins.pack.parts')}</dt>
            <dd>{pack.entries.map(entryName).join(' · ')}</dd>
          </>
        )}
        {review.action !== 'uninstall' && review.from === 'source' && (
          <>
            <dt>{t('plugins.sources.origin')}</dt>
            <dd>
              <bdi>{review.source === 'builtin' ? t('plugins.sources.builtin') : review.location}</bdi>
            </dd>
          </>
        )}
        {requirementText(pack) && (
          <>
            <dt>{t('plugins.pack.requires')}</dt>
            <dd>{requirementText(pack)}</dd>
          </>
        )}
        {!official && <PackageHashes signer={pack.signer} digest={pack.digest} />}
      </dl>
      {review.action === 'uninstall' ? (
        <p>{t('plugins.pack.removal')}</p>
      ) : (
        <>
          {!!review.plan.add.length && (
            <section className="package-additions">
              <h4>{t(batch ? 'plugins.market.also' : 'plugins.pack.alsoInstall', { n: review.plan.add.length })}</h4>
              {review.plan.add.map((item) => (
                <div key={item.id} data-package-dependency={item.id}>
                  <strong>
                    {item.id} · {item.version}
                  </strong>{' '}
                  · {t(item.signer ? 'plugins.pack.signed' : 'plugins.pack.unsigned')}
                  {item.source !== 'registry' && (
                    <dl className="settings-facts">
                      {(review.from !== 'source' || item.source !== review.source) && (
                        <>
                          <dt>{t('plugins.sources.origin')}</dt>
                          <dd>
                            <bdi>{item.source === 'builtin' ? t('plugins.sources.builtin') : item.location}</bdi>
                          </dd>
                        </>
                      )}
                      <PackageHashes signer={item.signer} digest={item.digest} />
                    </dl>
                  )}
                </div>
              ))}
            </section>
          )}
          {!!review.plan.disabled.length && (
            <p className="callout warning small">{t('plugins.pack.disabledDependencies', { plugins: review.plan.disabled.join(', ') })}</p>
          )}
          {official && pack.signer ? (
            <p>{t('plugins.pack.official')}</p>
          ) : (
            pack.signer && (
              <p>
                {t(
                  (review.previous?.nextSigner ?? review.previous?.signer) === pack.signer ? 'plugins.pack.sameKey' : 'plugins.pack.trust',
                )}
              </p>
            )
          )}
          {remote && (
            <p>
              {t(review.from === 'source' ? 'plugins.pack.remoteHint' : localParts ? 'plugins.pack.remoteUI' : 'plugins.pack.remoteSend')}
            </p>
          )}
          {entries.includes('machine') && <p>{t('plugins.pack.sync')}</p>}
        </>
      )}
    </div>
  );
}

export function PackageReview({ manager, remote }: { manager: PackageManager; remote: boolean }) {
  const { operation, confirm, cancel } = manager;
  if (operation.step === 'failed')
    return (
      <Dialog data-package-error={operation.issue} title={t('plugins.pack.error')} onCancel={cancel}>
        <div className="dialog-body" role="alert">
          {operation.problem
            ? t(`plugins.pack.problem.${operation.problem.kind}`, {
                consumer: operation.problem.consumer,
                plugin: operation.problem.id,
                range: 'range' in operation.problem ? operation.problem.range : '',
              })
            : t(`plugins.pack.error.${operation.issue}`)}
        </div>
        <div className="dialog-actions">
          <button type="button" autoFocus onClick={cancel}>
            {t('plugins.pack.close')}
          </button>
        </div>
      </Dialog>
    );
  if (!('review' in operation)) return null;
  const warning = operation.step === 'warning' || (operation.step === 'posting' && operation.warning);
  const { review } = operation;
  const { action } = review;
  const unsigned = needsWarning(review);
  const batch = batchSize(review);
  const text = warning
    ? t(action === 'install' ? 'plugins.pack.allowInstall' : 'plugins.pack.allowUpdate')
    : unsigned
      ? t('plugins.pack.continue')
      : t(`plugins.pack.${action}`);
  return (
    <ConfirmDialog
      key={warning ? 'warning' : 'review'}
      data-package-review={warning ? 'unsigned' : action}
      title={
        batch && !warning
          ? t(action === 'uninstall' ? 'plugins.market.removeReview' : 'plugins.market.review', { n: batch })
          : t(warning ? 'plugins.pack.confirmUnsigned' : `plugins.pack.review.${action}`)
      }
      body={<ReviewBody review={review} remote={remote} warning={warning} />}
      confirm={text}
      onConfirm={confirm}
      onCancel={cancel}
      busy={operation.step === 'posting'}
      danger={warning || action === 'uninstall'}
    />
  );
}
