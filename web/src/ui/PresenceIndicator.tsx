// Who else looks at the same terminal or chat: the initials of the other
// viewers, a few and then "+N", all of them named in a Tooltip, and "View
// only" when this page only watches. It draws what its caller gives it.
import { t } from '../i18n/kit';
import { Tooltip } from './Tooltip';

/** Another device or person viewing the same thing. */
export interface Viewer {
  id: string;
  /** A person's or a device's name. */
  name: string;
  /** Its device, when the name is a person's ("MacBook", "iPhone"). */
  device?: string;
  /** It only watches. */
  viewOnly?: boolean;
}

/** The initials a viewer is drawn with: the first letters of its first two
 * words (one character of a name written without spaces, as in Chinese). */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = (w: string) => Array.from(w)[0] ?? '';
  const pick = words.length > 1 ? first(words[0]!) + first(words[1]!) : first(words[0]!);
  return pick.toLocaleUpperCase();
}

function viewerLine(v: Viewer): string {
  const who = v.device ? t('ui.presence.onDevice', { name: v.name, device: v.device }) : v.name;
  return v.viewOnly ? t('ui.presence.watching', { who }) : who;
}

export function PresenceIndicator({
  viewers,
  viewOnly = false,
  max = 3,
}: {
  /** The others viewing it (not this page). */
  viewers: readonly Viewer[];
  /** This page only watches: it says so. */
  viewOnly?: boolean;
  /** The most initials drawn; the others are counted. */
  max?: number;
}) {
  if (!viewers.length && !viewOnly) return null;
  const shown = viewers.slice(0, max);
  const more = viewers.length - shown.length;
  const names = viewers.map(viewerLine).join('\n');
  return (
    <span className="ui-presence" data-presence="">
      {viewers.length > 0 && (
        <Tooltip content={t('ui.presence.others', { names })}>
          <span
            className="ui-presence-faces"
            role="img"
            aria-label={t('ui.presence.count', { n: viewers.length })}
            tabIndex={0}
            data-viewers={viewers.length}
          >
            {shown.map((v) => (
              <span key={v.id} className="ui-presence-face" data-view-only={v.viewOnly || undefined} aria-hidden>
                {initials(v.name)}
              </span>
            ))}
            {more > 0 && (
              <span className="ui-presence-face ui-presence-more" aria-hidden>
                +{more}
              </span>
            )}
          </span>
        </Tooltip>
      )}
      {viewOnly && (
        <span className="ui-presence-view-only" data-view-only-label="">
          {t('ui.presence.viewOnly')}
        </span>
      )}
    </span>
  );
}
