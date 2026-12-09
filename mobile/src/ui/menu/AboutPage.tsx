// About: the app's name and version.
import { Info } from 'lucide-react';
import { ListRow } from '../../../../web/src/ui/ListRow.tsx';
import pkg from '../../../package.json';
import { APP_NAME } from '../../brand.ts';
import { t } from '../../i18n/index.ts';
import { Group, Rows } from '../Page.tsx';
import { MenuFrame } from './MenuLayer.tsx';

export function AboutPage() {
  return (
    <MenuFrame title={t('menu.about')}>
      <Group title={APP_NAME}>
        <Rows>
          <ListRow icon={<Info />} title={t('about.version')} meta={pkg.version} data-row="version" />
        </Rows>
      </Group>
      <p className="m-note">{t('about.hint', { app: APP_NAME })}</p>
    </MenuFrame>
  );
}
