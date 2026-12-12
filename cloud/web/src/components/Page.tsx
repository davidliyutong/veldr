// A page of the signed-in portal: in the wide layout its title and what it
// is for at the top of the content, its actions at their end, as a page of
// the desktop app's settings; in the narrow one a bar on top, as the
// phone's: back to the home list, the title, the actions as icon buttons.
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ChevronLeft } from 'lucide-react';
import { IconButton } from '../../../../web/src/ui/IconButton.tsx';
import { useI18n } from '../i18n/index.tsx';
import { useLayout } from '../lib/layout.tsx';
import { HOME } from './nav.ts';

export function Page({
  title,
  description,
  actions,
  narrowActions,
  children,
}: {
  title: string;
  description?: string;
  /** The page's own actions (wide: buttons with their names). */
  actions?: ReactNode;
  /** The same actions in the narrow layout's bar (icon buttons); `actions`
   * when not given. */
  narrowActions?: ReactNode;
  children: ReactNode;
}) {
  const layout = useLayout();
  if (layout === 'narrow')
    return (
      <>
        <AppBar title={title} back actions={narrowActions ?? actions} />
        <div className="portal-page" data-page="">
          {description && <p className="portal-page-desc">{description}</p>}
          {children}
        </div>
      </>
    );
  return (
    <div className="portal-page" data-page="">
      <div className="portal-page-head">
        <div className="portal-page-titles">
          <h1 className="portal-page-title">{title}</h1>
          {description && <p className="portal-page-desc">{description}</p>}
        </div>
        {actions && <div className="portal-page-actions">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

/** The narrow layout's bar: sticky, opaque, in the bars' grey. Back goes
 * back in the history when the page was entered from the home list (so the
 * browser's back and this one agree), else to the home list in its place. */
export function AppBar({ title, back, actions }: { title: ReactNode; back?: boolean; actions?: ReactNode }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const goBack = () => {
    if ((location.state as { fromHome?: boolean } | null)?.fromHome) navigate(-1);
    else navigate(HOME, { replace: true });
  };
  return (
    <header className="portal-appbar">
      {back && <IconButton icon={<ChevronLeft aria-hidden />} label={t('nav.back')} onPress={goBack} data-back="" />}
      <h1 className="portal-appbar-title ellipsis">{title}</h1>
      {actions && <div className="portal-appbar-actions">{actions}</div>}
    </header>
  );
}
