// The portal draws with the web UI's design tokens, controls and kit
// (docs/features/52-ui-components.md#the-cloud-portal): their stylesheets
// in the web UI's order, never its base.css (which keeps the page from
// scrolling), then the portal's own, which have no color of their own.
import '../../../web/src/tokens.css';
import '../../../web/src/styles/vars.css';
import '../../../web/src/styles/controls.css';
import '../../../web/src/ui/ui.css';
import '../../../web/src/styles/menu.css';
import '../../../web/src/styles/overlays.css';
import '../../../web/src/styles/dialogs.css';
import '../../../web/src/styles/picker.css';
import './styles/base.css';
import './styles/portal.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { bootLocale } from './i18n/index.tsx';
import { readThemeChoice, resolveTheme } from './lib/appearance.tsx';
import { currentLayout } from './lib/layout.tsx';

async function bootstrap(): Promise<void> {
  // The theme and the layout from the first paint (their providers keep
  // them), and the kit's messages in the language shown.
  document.documentElement.dataset.theme = resolveTheme(readThemeChoice());
  document.documentElement.dataset.layout = currentLayout();
  await bootLocale();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void bootstrap();
