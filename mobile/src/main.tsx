import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { readAppearance } from './app/appearance.ts';
import { applyLanguage } from './app/language.ts';
import { MobileCloudClient } from './auth/cloudClient.ts';
import { loadMobileRuntimeConfig } from './config.ts';

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

async function bootstrap(): Promise<void> {
  const rootEl = document.getElementById('root');
  if (!rootEl) return;

  // The runtime config, and the app's language with the web UI's messages
  // in it (its kit and the chats' view speak them).
  const [config] = await Promise.all([
    loadMobileRuntimeConfig().catch(() => ({ cloudUrl: null })),
    applyLanguage(readAppearance().language),
  ]);
  const cloud = config.cloudUrl !== null ? new MobileCloudClient({ baseUrl: config.cloudUrl }) : null;

  createRoot(rootEl).render(
    <StrictMode>
      <App cloud={cloud} />
    </StrictMode>,
  );
}

void bootstrap();
