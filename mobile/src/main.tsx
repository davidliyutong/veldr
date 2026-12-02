import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/mobile.css';
import { App } from './App.tsx';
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

  const config = await loadMobileRuntimeConfig().catch(() => ({ cloudUrl: null }));
  const cloud = config.cloudUrl !== null ? new MobileCloudClient({ baseUrl: config.cloudUrl }) : null;

  createRoot(rootEl).render(
    <StrictMode>
      <App cloud={cloud} />
    </StrictMode>,
  );
}

void bootstrap();
