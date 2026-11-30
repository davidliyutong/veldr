// Registers the Paired Devices core page in Settings.
import { t } from '../../i18n';
import { registerCorePage } from '../settings/pages';
import { DEVICES_PAGE, PairedDevicesPage } from './PairedDevicesPage';

registerCorePage({
  id: DEVICES_PAGE,
  order: 82,
  label: () => t('settings.section.devices'),
  component: PairedDevicesPage,
});
