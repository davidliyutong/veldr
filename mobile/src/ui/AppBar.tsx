// A page's title bar: a bar high, the sidebar's grey, a divider below, clear
// of the screen's top and side safe areas. On the left what leads back (the
// back button, the home list's Hub), the title, then the page's actions;
// its buttons are the kit's IconButton, a bar high (appBar.css), whose hint
// is its name (a long press on a touch screen). Below it, on the pages that have them, the notices of the app: a
// connection in trouble, an agent that changed while the user looked
// elsewhere; nothing when there is none.
import type { ReactNode } from 'react';
import { ChevronLeft, MoreHorizontal } from 'lucide-react';
import { IconButton } from '../../../web/src/ui/IconButton.tsx';
import { t } from '../i18n/index.ts';
import './appBar.css';

export function AppBar({
  leading,
  title,
  subtitle,
  actions,
  below,
}: {
  readonly leading?: ReactNode;
  readonly title?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
  /** Rows under the bar (the notices), in its grey. */
  readonly below?: ReactNode;
}) {
  return (
    <header className="m-bar">
      <div className="m-bar-row">
        {leading}
        <div className="m-bar-title">
          {title !== undefined && <div className="m-bar-heading ellipsis">{title}</div>}
          {subtitle !== undefined && <div className="m-bar-sub ellipsis">{subtitle}</div>}
        </div>
        {actions && <div className="m-bar-actions">{actions}</div>}
      </div>
      {below}
    </header>
  );
}

/** Back to where the user came from. */
export function BackButton({ onBack, label }: { readonly onBack: () => void; readonly label?: string }) {
  return <IconButton icon={<ChevronLeft aria-hidden />} label={label ?? t('nav.back')} onPress={onBack} data-back="" />;
}

/** The "⋯" of a page: its menu. */
export function MoreButton({ onOpen, label }: { readonly onOpen: () => void; readonly label: string }) {
  return <IconButton icon={<MoreHorizontal aria-hidden />} label={label} hasPopup="menu" onPress={onOpen} />;
}
