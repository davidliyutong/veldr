// The portal draws with the web UI's design tokens, controls and kit
// (docs/features/52-ui-components.md#the-cloud-portal): their stylesheets
// in the web UI's order, never its base.css (which keeps the page from
// scrolling), then the portal's own, which have no color of their own.
import '@workspace/ui/tokens.css';
import '@workspace/ui/styles/vars.css';
import '@workspace/ui/styles/controls.css';
import '@workspace/ui/styles/ui.css';
import '@workspace/ui/styles/menu.css';
import '@workspace/ui/styles/overlays.css';
import '@workspace/ui/styles/dialogs.css';
import '@workspace/ui/styles/picker.css';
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
  const locale = await bootLocale();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App bootLanguage={locale} />
    </StrictMode>,
  );
}

void bootstrap();
