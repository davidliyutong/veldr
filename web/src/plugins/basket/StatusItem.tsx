// The status bar's count of what the basket holds, which shows (or hides)
// its panel; nothing while it is empty, so a status bar of someone who
// never collects is as it was.
import { ShoppingBasket } from 'lucide-react';
import { togglePanel } from '../../components/RightBar';
import { t } from '../../i18n';
import { Tooltip } from '../../ui';
import { BASKET_PANEL } from './commands';
import { useBasket } from './state';
import './basket.css';

export function BasketStatusItem() {
  const n = useBasket((s) => s.items.length);
  if (!n) return null;
  const label = t('basket.status', { n });
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className="status-command basket-status"
        aria-label={label}
        onClick={() => togglePanel(BASKET_PANEL)}
        data-basket-status=""
      >
        <ShoppingBasket />
        <span>{n}</span>
      </button>
    </Tooltip>
  );
}
